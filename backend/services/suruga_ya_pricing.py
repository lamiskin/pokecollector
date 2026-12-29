"""Suruga-ya JPY pricing for owned Japanese cards.

Personal, local-only feature — not part of the upstream TCGdex sync. Suruga-ya
has no number/set key for pre-2002 (vintage "旧裏") prints, so matching relies
on the set's release date (which does exist locally, from TCGdex's own
`releaseDate` field) plus, when present, an explicit NNN/NNN print number for
modern cards. A listing that can't be tied to the card by one of those two
signals is skipped rather than guessed at — a wrong vintage-print match is
worse than no price at all.

Fetching goes through Byparr (a FlareSolverr-API-compatible sidecar, see
docker-compose.yml's `byparr` service) rather than a browser in this process —
Suruga-ya sits behind a Cloudflare Turnstile challenge that plain/patched
Playwright couldn't get past, confirmed not IP-related. Byparr solves the
challenge with a hardened Firefox build and hands back plain HTML, so this
module only needs an HTTP client and an HTML parser.
"""

from __future__ import annotations

import datetime
import logging
import os
import re
from dataclasses import dataclass
from urllib.parse import quote

import httpx
from bs4 import BeautifulSoup
from sqlalchemy.orm import Session

from services.price_history_sources import HistoryQuote, PriceHistorySource
from services.stop_signal import is_stop_requested, wait_for_stop

logger = logging.getLogger(__name__)

SEARCH_URL = "https://www.suruga-ya.jp/search"
VINTAGE_SUFFIX = "　旧裏"  # full-width space + "old back" — Suruga-ya's vintage-print filter term
REQUEST_DELAY_SECONDS = 1.5  # be a polite, low-volume crawler — this runs on ~dozens of cards, once a week
BYPARR_TIMEOUT_MS = 60000
BYPARR_URL = os.getenv("BYPARR_URL", "http://byparr:8191/v1")

# Static JPY→EUR fallback for when the live exchange-rate lookup fails entirely —
# precision doesn't matter much here; it only needs to be roughly sane.
JPY_EUR_FALLBACK_RATE = 0.0054


def fetch_jpy_to_eur_rate() -> float:
    """Live JPY→EUR rate, fetched once per sync run (not per card — see
    Card.price_jpy_eur_equivalent's docstring for why this isn't a per-read lookup).
    """
    from services.exchange_rates import get_exchange_rate

    try:
        return get_exchange_rate("JPY", "EUR")["rate"]
    except Exception:
        logger.warning("Live JPY/EUR rate lookup failed, using static fallback")
        return JPY_EUR_FALLBACK_RATE


_RARITY_MARKER_RE = re.compile(r"\[([●◆★◇])\]")
_NUMBER_TOTAL_RE = re.compile(r"^(\d+)/(\d+)")
_YEN_RE = re.compile(r"￥\s*([\d,]+)")
_RELEASE_DATE_RE = re.compile(r"発売日[：:]\s*(\d{4})/(\d{2})/(\d{2})")


@dataclass
class SurugaYaCandidate:
    title: str
    rarity_marker: str | None
    is_holo: bool
    number: str | None
    total: str | None
    release_date: str | None  # normalized to YYYY-MM-DD, matching Set.release_date
    price_low: float | None
    price_high: float | None
    marketplace_price: float | None
    in_stock: bool
    product_url: str


def build_search_url(query: str) -> str:
    return f"{SEARCH_URL}?search_word={quote(query)}"


def safe_product_url(value: str | None) -> str | None:
    """Keep only an absolute HTTP(S) listing URL from scraped marketplace HTML.

    ``Card.price_jpy_source_url`` is rendered as a link in the card UI. Scraped
    values are third-party data, so a ``javascript:`` or ``data:`` href must not
    reach the browser even if the marketplace or the scrape is compromised.
    """
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not candidate:
        return None
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(candidate)
    except ValueError:
        return None
    if parts.scheme.lower() not in {"http", "https"} or not parts.netloc:
        return None
    return candidate


def _parse_yen(text: str | None) -> float | None:
    if not text:
        return None
    match = _YEN_RE.search(text)
    if not match:
        return None
    return float(match.group(1).replace(",", ""))


def parse_release_date(text: str | None) -> str | None:
    """'[発売日：1996/10/20]' -> '1996-10-20', matching the local Set.release_date format."""
    match = _RELEASE_DATE_RE.search(text or "")
    if not match:
        return None
    return f"{match.group(1)}-{match.group(2)}-{match.group(3)}"


def parse_price_range(price_text: str | None) -> tuple[float | None, float | None]:
    """'中古：￥580 ～ ￥1,280 税込' / '中古：￥280 税込' / '品切れ' -> (low, high)."""
    if not price_text or "品切れ" in price_text:
        return None, None
    amounts = [float(a.replace(",", "")) for a in re.findall(r"￥\s*([\d,]+)", price_text)]
    if not amounts:
        return None, None
    if len(amounts) == 1:
        return amounts[0], amounts[0]
    return amounts[0], amounts[-1]


def representative_jpy_price(
    low: float | None, high: float | None, marketplace: float | None
) -> float | None:
    """One JPY figure to stand in for 'the' price of a matched listing, mirroring
    Cardmarket's "avg" semantics rather than the rock-bottom lowest condition tier.
    """
    if low is not None and high is not None:
        return (low + high) / 2
    if low is not None:
        return low
    if high is not None:
        return high
    return marketplace


def _history_quotes(card):
    amount = representative_jpy_price(card.price_jpy_low, card.price_jpy_high, card.price_jpy_marketplace)
    if amount and card.price_jpy_eur_equivalent:
        finish = "Holo" if card.price_jpy_variant == "holo" else "Normal"
        yield HistoryQuote(amount, "JPY", card.price_jpy_eur_equivalent / amount, finish)


# Not in PRICE_HISTORY_SOURCES: the daily sync would repeat a price that is only
# checked weekly. It is recorded when it is checked instead.
SURUGA_YA_HISTORY = PriceHistorySource("suruga_ya", _history_quotes)


def build_candidate(
    *,
    title: str | None,
    release_date_line: str | None,
    price_text: str | None,
    marketplace_text: str | None,
    product_url: str,
) -> SurugaYaCandidate:
    title = (title or "").strip()
    rarity_match = _RARITY_MARKER_RE.search(title)
    rarity_marker = rarity_match.group(1) if rarity_match else None
    is_holo = "(キラ)" in title or rarity_marker == "★"

    number_total_match = _NUMBER_TOTAL_RE.match(title)
    number = number_total_match.group(1) if number_total_match else None
    total = number_total_match.group(2) if number_total_match else None

    price_low, price_high = parse_price_range(price_text)

    return SurugaYaCandidate(
        title=title,
        rarity_marker=rarity_marker,
        is_holo=is_holo,
        number=number,
        total=total,
        release_date=parse_release_date(release_date_line),
        price_low=price_low,
        price_high=price_high,
        marketplace_price=_parse_yen(marketplace_text),
        in_stock=price_low is not None,
        product_url=product_url,
    )


def select_best_match(
    candidates: list[SurugaYaCandidate],
    *,
    target_release_date: str | None = None,
    target_number: str | None = None,
    target_total: str | None = None,
    prefer_holo: bool = False,
) -> SurugaYaCandidate | None:
    """Pick the Suruga-ya listing that best represents the given local card.

    Two independent signals, tried in order of confidence:
    1. An exact NNN/NNN print number match — unambiguous when the title has
       one (modern cards). Wins outright, no other tie-break needed.
    2. An exact release-date match against the card's own set — the only
       signal available for vintage prints, which carry no number/set key on
       Suruga-ya at all. Among same-date candidates, prefer the one whose
       holo-ness (rarity marker / "(キラ)") agrees with the locally recorded
       variant, then prefer one that's actually in stock.

    Returns None rather than guessing when neither signal narrows it down —
    a wrong print match is worse than no price.
    """
    if not candidates:
        return None

    if target_number and target_total:
        number_matches = [
            c for c in candidates if c.number == target_number and c.total == target_total
        ]
        if len(number_matches) == 1:
            return number_matches[0]
        if len(number_matches) > 1:
            in_stock = [c for c in number_matches if c.in_stock]
            return (in_stock or number_matches)[0]

    if not target_release_date:
        return None

    dated = [c for c in candidates if c.release_date == target_release_date]
    if not dated:
        return None
    if len(dated) == 1:
        return dated[0]

    holo_matches = [c for c in dated if c.is_holo == prefer_holo]
    pool = holo_matches or dated
    in_stock = [c for c in pool if c.in_stock]
    return (in_stock or pool)[0]


def fetch_html_via_byparr(url: str, *, client: httpx.Client) -> str | None:
    """Resolve one URL through Byparr's FlareSolverr-compatible API and return the HTML.

    Byparr solves Suruga-ya's Cloudflare Turnstile challenge with a hardened Firefox
    build and hands back the final page; a fresh solve costs roughly 10s, which is fine
    at this volume (a few dozen cards, once a week).
    """
    try:
        response = client.post(
            BYPARR_URL,
            json={"cmd": "request.get", "url": url, "maxTimeout": BYPARR_TIMEOUT_MS},
            timeout=BYPARR_TIMEOUT_MS / 1000 + 10,
        )
        response.raise_for_status()
        payload = response.json()
    except Exception:
        logger.exception("Byparr request failed for %s", url)
        return None

    if payload.get("status") != "ok":
        logger.warning("Byparr could not resolve %s: %s", url, payload.get("message"))
        return None
    return payload.get("solution", {}).get("response")


def parse_item_html(item) -> SurugaYaCandidate | None:
    """Build a candidate from one BeautifulSoup `.item` element. Only the DOM traversal
    lives here — all string parsing goes through build_candidate() so it stays
    unit-testable without any HTML at all.
    """
    title_el = item.select_one("h3.product-name")
    if not title_el:
        return None
    title = title_el.get_text()

    release_el = item.select_one(".release_date")
    release_date_line = release_el.get_text() if release_el else None

    price_el = item.select_one(".price_teika")
    price_text = price_el.get_text() if price_el else None
    if not price_text:
        stock_el = item.select_one(".item_price .price")
        price_text = stock_el.get_text() if stock_el else None

    marketplace_el = item.select_one(".makeplaTit .text-red strong")
    marketplace_text = marketplace_el.get_text() if marketplace_el else None

    link_el = item.select_one(".title a")
    href = link_el.get("href") if link_el else None
    product_url = ""
    if href:
        product_url = href if href.startswith("http") else f"https://www.suruga-ya.jp{href}"

    return build_candidate(
        title=title,
        release_date_line=release_date_line,
        price_text=price_text,
        marketplace_text=marketplace_text,
        product_url=product_url,
    )


def fetch_candidates(query: str, *, client: httpx.Client) -> list[SurugaYaCandidate]:
    """Fetch and parse Suruga-ya search results for one query string."""
    html = fetch_html_via_byparr(build_search_url(query), client=client)
    if not html:
        return []
    soup = BeautifulSoup(html, "html.parser")
    candidates = [parse_item_html(item) for item in soup.select(".item")]
    return [c for c in candidates if c is not None]


def sync_jp_prices_for_collection(db: Session) -> dict:
    """Fetch Suruga-ya prices for every distinct Japanese card actually in the collection.

    Scope is deliberately owned-cards-only, re-derived from the collection table each
    run (not a fixed list).
    """
    from models import Card, CollectionItem, Set
    from services.sync_service import record_history_quotes

    card_ids = [
        row[0]
        for row in (
            db.query(CollectionItem.card_id)
            .join(Card, Card.id == CollectionItem.card_id)
            .filter(Card.lang == "ja")
            .distinct()
            .all()
        )
    ]
    cards = db.query(Card).filter(Card.id.in_(card_ids)).all() if card_ids else []

    attempted = 0
    updated = 0
    no_match = 0
    failed = 0
    interrupted = False

    if not cards:
        return {"attempted": 0, "updated": 0, "no_match": 0, "failed": 0, "interrupted": False}

    if is_stop_requested():
        return {"attempted": 0, "updated": 0, "no_match": 0, "failed": 0, "interrupted": True}

    jpy_to_eur_rate = fetch_jpy_to_eur_rate()

    with httpx.Client() as client:
        for card in cards:
            if is_stop_requested():
                interrupted = True
                break
            attempted += 1
            try:
                set_row = (
                    db.query(Set)
                    .filter(Set.tcg_set_id == card.set_id, Set.lang == "ja")
                    .first()
                )
                target_release_date = set_row.release_date if set_row else None
                target_total = str(set_row.printed_total) if set_row and set_row.printed_total else None

                collection_row = (
                    db.query(CollectionItem).filter(CollectionItem.card_id == card.id).first()
                )
                prefer_holo = bool(
                    collection_row and collection_row.variant in ("Holo", "Reverse Holo")
                )

                candidates = fetch_candidates(f"{card.name}{VINTAGE_SUFFIX}", client=client)
                if is_stop_requested():
                    interrupted = True
                    break
                if not candidates:
                    candidates = fetch_candidates(card.name, client=client)

                best = select_best_match(
                    candidates,
                    target_release_date=target_release_date,
                    target_number=card.number,
                    target_total=target_total,
                    prefer_holo=prefer_holo,
                )

                if best is None:
                    no_match += 1
                    if wait_for_stop(REQUEST_DELAY_SECONDS):
                        interrupted = True
                        break
                    continue

                card.price_jpy_low = best.price_low
                card.price_jpy_high = best.price_high
                card.price_jpy_marketplace = best.marketplace_price
                card.price_jpy_variant = "holo" if best.is_holo else "normal"
                card.price_jpy_match_note = f"{best.title} ({best.release_date or 'date unknown'})"
                card.price_jpy_source_url = safe_product_url(best.product_url)
                card.price_jpy_updated_at = datetime.datetime.utcnow()
                representative_jpy = representative_jpy_price(
                    best.price_low, best.price_high, best.marketplace_price
                )
                card.price_jpy_eur_equivalent = (
                    representative_jpy * jpy_to_eur_rate if representative_jpy is not None else None
                )
                record_history_quotes(db, [card], datetime.date.today(), (SURUGA_YA_HISTORY,))
                db.commit()
                updated += 1
            except Exception:
                logger.exception("Suruga-ya price fetch failed for card %s", card.id)
                db.rollback()
                failed += 1
            if wait_for_stop(REQUEST_DELAY_SECONDS):
                interrupted = True
                break

    return {
        "attempted": attempted,
        "updated": updated,
        "no_match": no_match,
        "failed": failed,
        "interrupted": interrupted,
    }
