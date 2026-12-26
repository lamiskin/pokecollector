"""Whether a Pokémon card is an ordinary one, or an ex, GX, V and so on."""
import re

_SPECIAL_SUFFIXES = {"ex", "gx", "v", "tag team-gx", "legend"}
_SPECIAL_STAGES = {"vmax", "vstar", "v-union", "mega", "break", "turbo", "level-up"}
# Some catalogue rows carry neither label, so the end of the name counts too.
# Japanese and German names often have no space before the mechanic.
_SPECIAL_NAME = re.compile(
    r"(?:(?<![A-Za-z])(?:x?ex|gx|v|vmax|vstar|v-union|break|turbo|legend)|(?<![A-Za-z])lv\.?\s?x)"
    r"(?:\s*[\[(（].*)?$",
    re.IGNORECASE,
)


def is_normal_card(card):
    """True for a card without a special mechanic, whatever its rarity or art."""
    if (card.suffix or "").strip().lower() in _SPECIAL_SUFFIXES:
        return False
    if (card.stage or "").strip().lower() in _SPECIAL_STAGES:
        return False
    # "Unown V" is the letter V unless the label says otherwise.
    if (card.name or "").strip().lower() == "unown v":
        return True
    return not _SPECIAL_NAME.search((card.name or "").strip())
