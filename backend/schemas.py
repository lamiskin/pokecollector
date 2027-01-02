from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, computed_field, field_validator, model_validator
from typing import Optional, List, Any, Literal, Dict, Annotated
from datetime import datetime, date
from services.collection_variants import CollectionVariant, normalize_collection_variant
from services.rarities import rarity_rank

# An amount of money a client may send. JSON bodies can carry NaN and Infinity.
MoneyInput = Annotated[float, Field(ge=0, allow_inf_nan=False)]


CardCondition = Literal["Mint", "NM", "LP", "MP", "HP"]


class PricingWarningsRequest(BaseModel):
    card_ids: List[Annotated[str, Field(min_length=1, max_length=200)]] = Field(min_length=1, max_length=500)


class PricingWarningCard(BaseModel):
    id: str
    name: str
    number: str
    rarity: Optional[str] = None
    set_id: str
    lang: str


class PricingWarning(BaseModel):
    code: Literal['shared_cardmarket_product'] = 'shared_cardmarket_product'
    severity: Literal['possible_mismatch'] = 'possible_mismatch'
    product_id: int
    other_cards: List[PricingWarningCard]


class PricingWarningsResponse(BaseModel):
    warnings: Dict[str, List[PricingWarning]]


class SetBase(BaseModel):
    id: str                             # Composite DB key: "sv1_en" / "sv1_zh-tw"
    tcg_set_id: Optional[str] = None   # Original TCGdex set ID: "sv1"
    name: str
    translated_name: Optional[str] = None
    translated_name_lang: Optional[str] = None
    series: Optional[str] = None
    release_date: Optional[str] = None
    total: int = 0
    printed_total: int = 0
    images_symbol: Optional[str] = None
    images_logo: Optional[str] = None
    abbreviation: Optional[str] = None
    is_new: bool = False
    is_digital: bool = False
    lang: str = "en"                    # TCGdex language code, never "both"
    owned_count: int = 0

    class Config:
        from_attributes = True


class CardBase(BaseModel):
    id: str
    tcg_card_id: Optional[str] = None
    lang: Optional[str] = None
    name: str
    set_id: Optional[str] = None
    number: Optional[str] = None
    rarity: Optional[str] = None
    types: Optional[List[str]] = None
    supertype: Optional[str] = None
    subtypes: Optional[List[str]] = None
    hp: Optional[str] = None
    artist: Optional[str] = None
    stage: Optional[str] = None
    evolve_from: Optional[str] = None
    suffix: Optional[str] = None
    trainer_type: Optional[str] = None
    energy_type: Optional[str] = None
    card_effect: Optional[str] = None
    regulation_mark: Optional[str] = None
    attacks: Optional[List[Any]] = None
    abilities: Optional[List[Any]] = None
    weaknesses: Optional[List[Any]] = None
    resistances: Optional[List[Any]] = None
    dex_ids: Optional[List[int]] = None
    pokedex_entry_ids: Optional[List[str]] = None
    cardmarket_products: Optional[List[Any]] = None
    retreat: Optional[int] = None
    playable_fingerprint: Optional[str] = None
    images_small: Optional[str] = None
    images_large: Optional[str] = None
    image_source_lang: Optional[str] = None
    data_source_lang: Optional[str] = None
    custom_image_url: Optional[str] = None
    # Viewer-scoped manual fallback. ``custom_image_url`` is the shared
    # installation-wide value; these two only describe the signed-in viewer's
    # own override and are null when they have none.
    custom_image_url_override: Optional[str] = None
    custom_image_proxy_url: Optional[str] = None
    is_custom: bool = False
    custom_owner_id: Optional[int] = None
    custom_owner_username: Optional[str] = None
    is_custom_owner: bool = False
    is_shared_template: bool = False
    is_digital: bool = False
    price_market: Optional[float] = None
    price_low: Optional[float] = None
    price_mid: Optional[float] = None
    price_high: Optional[float] = None
    price_trend: Optional[float] = None
    price_avg1: Optional[float] = None
    price_avg7: Optional[float] = None
    price_avg30: Optional[float] = None
    # Cardmarket holo
    price_market_holo: Optional[float] = None
    price_low_holo: Optional[float] = None
    price_trend_holo: Optional[float] = None
    price_avg1_holo: Optional[float] = None
    price_avg7_holo: Optional[float] = None
    price_avg30_holo: Optional[float] = None
    # TCGPlayer
    price_tcg_normal_low: Optional[float] = None
    price_tcg_normal_mid: Optional[float] = None
    price_tcg_normal_high: Optional[float] = None
    price_tcg_normal_market: Optional[float] = None
    price_tcg_reverse_low: Optional[float] = None
    price_tcg_reverse_mid: Optional[float] = None
    price_tcg_reverse_market: Optional[float] = None
    price_tcg_holo_low: Optional[float] = None
    price_tcg_holo_mid: Optional[float] = None
    price_tcg_holo_market: Optional[float] = None
    price_tcg_first_edition_market: Optional[float] = None
    price_tcg_usd_to_eur: Optional[float] = None
    tcgplayer_fallback_allowed: bool = False
    price_source_lang: Optional[str] = None
    # Suruga-ya JPY prices — personal, local-only feature. price_jpy_eur_equivalent is
    # the only one of these that feeds into "the" effective price (as a last resort,
    # see effective_market_price); the rest are exposed for display/provenance only.
    price_jpy_low: Optional[float] = None
    price_jpy_high: Optional[float] = None
    price_jpy_marketplace: Optional[float] = None
    price_jpy_variant: Optional[str] = None
    price_jpy_match_note: Optional[str] = None
    price_jpy_source_url: Optional[str] = None
    price_jpy_eur_equivalent: Optional[float] = None
    # Hand-entered EUR fallback (personal, local-only) — absolute last resort in
    # effective_market_price(), used only when neither Cardmarket nor the JPY
    # price above exists.
    manual_value_override: Optional[float] = None
    # Variants
    variants_normal: Optional[bool] = None
    variants_reverse: Optional[bool] = None
    variants_holo: Optional[bool] = None
    variants_first_edition: Optional[bool] = None

    @computed_field
    @property
    def rarity_rank(self) -> Optional[int]:
        """Common-to-rare position for client sorting; null when unknown."""
        return rarity_rank(self.rarity)

    class Config:
        from_attributes = True


class CardCustomCreate(BaseModel):
    name: str
    set_id: Optional[str] = None
    number: Optional[str] = None
    rarity: Optional[str] = None
    types: Optional[List[str]] = None
    hp: Optional[str] = None
    artist: Optional[str] = None
    image_url: Optional[str] = None
    lang: Optional[str] = None
    is_shared_template: bool = False


class CustomCardUpdate(BaseModel):
    name: Optional[str] = None
    set_id: Optional[str] = None
    number: Optional[str] = None
    rarity: Optional[str] = None
    types: Optional[List] = None
    image_url: Optional[str] = None
    hp: Optional[str] = None
    lang: Optional[str] = None
    is_shared_template: Optional[bool] = None


class CardCustomImageUpdate(BaseModel):
    custom_image_url: Optional[str] = None
    # "user" edits the signed-in trainer's own fallback; "shared" edits the
    # installation-wide value and is restricted to administrators.
    scope: Literal["user", "shared"] = "user"


class CardManualValueUpdate(BaseModel):
    manual_value_override: Optional[MoneyInput] = None


class CardWithSet(CardBase):
    set_ref: Optional[SetBase] = None


class PrintingDetailTagCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class PrintingDetailTagUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class PrintingDetailTagResponse(BaseModel):
    id: int
    name: str
    value: Optional[str] = None
    effect_key: Optional[str] = None
    usage_count: int = 0
    created_at: Optional[datetime] = None

    class Config:
        from_attributes = True


class CollectionItemCreate(BaseModel):
    card_id: str
    quantity: int = Field(default=1, ge=1, le=999)
    condition: CardCondition = "NM"
    variant: CollectionVariant = CollectionVariant.NORMAL
    printing_details: List[str] = Field(default_factory=list, max_length=10)
    purchase_price: Optional[MoneyInput] = None
    lang: str = "en"  # fixed TCGdex language of this card item


class CollectionItemUpdate(BaseModel):
    quantity: Optional[int] = Field(default=None, ge=1, le=999)
    condition: Optional[CardCondition] = None
    variant: Optional[CollectionVariant] = None
    printing_details: Optional[List[str]] = Field(default=None, max_length=10)
    purchase_price: Optional[MoneyInput] = None
    lang: Optional[str] = None

    @field_validator("quantity", "condition")
    @classmethod
    def _not_null(cls, value):
        # Leaving the field out keeps the stored value; sending null would erase it.
        if value is None:
            raise ValueError("must not be null")
        return value


class BulkCollectionAddRequest(BaseModel):
    items: List[CollectionItemCreate]


class BulkCollectionAddedItem(BaseModel):
    id: int
    card_id: str
    name: Optional[str] = None
    quantity: int


class BulkCollectionAddResponse(BaseModel):
    added: int
    updated: int
    failed: int
    errors: List[str] = []
    # The rows the copies went into, so the client can offer them to wanted slots.
    items: List[BulkCollectionAddedItem] = []


class CollectionProductSourceResponse(BaseModel):
    product_card_id: int
    product_id: int
    product_name: str
    product_type: Optional[str] = None
    purchase_date: Optional[date] = None
    active_quantity: int = 0
    initial_quantity: int = 0
    linked_at: Optional[datetime] = None
    can_unlink: bool = False
    unlink_blocked_reason: Optional[str] = None


class CollectionItemResponse(BaseModel):
    id: int
    card_id: str
    quantity: int
    allocated_quantity: int = 0
    available_quantity: int = 0
    mapped_treatment_available: bool = False
    printing_effect: Optional[dict] = None
    condition: str
    variant: CollectionVariant = CollectionVariant.NORMAL
    printing_details: List[PrintingDetailTagResponse] = Field(default_factory=list)
    purchase_price: Optional[float] = None
    lang: str = "en"
    added_at: Optional[datetime] = None
    standard_legal: bool = False
    # True when the owner has their own private photo of this card. A flag rather
    # than the image: bytes use a separate authenticated endpoint so collection
    # listings stay small.
    has_scan_photo: bool = False
    product_sources: List[CollectionProductSourceResponse] = Field(default_factory=list)
    card: Optional[CardWithSet] = None

    class Config:
        from_attributes = True


class CollectionOfflineManifestResponse(BaseModel):
    version: int = 1
    user_id: int
    items: List[CollectionItemResponse]
    image_urls: List[str]
    missing_artwork_card_ids: List[str]


class WishlistItemCreate(BaseModel):
    card_id: str
    quantity: int = Field(1, ge=1, le=99)
    price_alert_above: Optional[MoneyInput] = None
    price_alert_below: Optional[MoneyInput] = None


class WishlistItemUpdate(BaseModel):
    quantity: Optional[int] = Field(None, ge=1, le=99)
    price_alert_above: Optional[MoneyInput] = None
    price_alert_below: Optional[MoneyInput] = None


class WishlistItemResponse(BaseModel):
    id: int
    card_id: str
    quantity: int = 1
    price_alert_above: Optional[float] = None
    price_alert_below: Optional[float] = None
    notified_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    card: Optional[CardWithSet] = None

    class Config:
        from_attributes = True


class PriceHistoryQuoteResponse(BaseModel):
    source: str
    finish: str = ""
    amount: float
    currency: str
    eur_rate: float


class PriceHistoryResponse(BaseModel):
    # Missing on a day that only has quotes from other markets.
    id: Optional[int] = None
    card_id: str
    date: date
    price_low: Optional[float] = None
    price_mid: Optional[float] = None
    price_high: Optional[float] = None
    price_market: Optional[float] = None
    price_trend: Optional[float] = None
    quotes: List[PriceHistoryQuoteResponse] = []

    class Config:
        from_attributes = True


class BinderCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: Optional[str] = None
    color: str = "#EE1515"
    binder_type: str = "collection"
    format: Optional[str] = None
    target_size: Optional[Literal[20, 40, 60]] = None
    icon_pokemon_id: Optional[int] = None


class BinderUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=255)
    description: Optional[str] = None
    color: Optional[str] = None
    binder_type: Optional[str] = None
    format: Optional[str] = None
    target_size: Optional[Literal[20, 40, 60]] = None
    icon_pokemon_id: Optional[int] = None
    is_public: Optional[bool] = None
    show_wishes: Optional[bool] = None


class BinderCardUpdate(BaseModel):
    required_quantity: int


class BinderLayoutPreview(BaseModel):
    # A generous safety bound for the page selector/overview, not sheet count.
    page_count: Optional[int] = Field(default=None, ge=1, le=500)
    rows: Literal[3] = 3
    columns: Literal[3, 4] = 3
    # Show page 1 alone (recto), then pair 2|3, 4|5 instead of 1|2.
    first_page_single: bool = False


class BinderLayoutUpdate(BinderLayoutPreview):
    expected_revision: str = Field(min_length=64, max_length=64)
    confirmed_unplace_ids: List[str] = Field(default_factory=list, max_length=6000)
    confirmed_wish_ids: List[str] = Field(default_factory=list, max_length=6000)


class BinderPlacementMove(BaseModel):
    binder_card_id: int = Field(gt=0)
    placement_id: Optional[str] = Field(default=None, min_length=36, max_length=36)
    page: Optional[int] = Field(default=None, ge=1, le=500)
    slot: Optional[int] = Field(default=None, ge=1, le=12)
    expected_revision: str = Field(min_length=64, max_length=64)
    confirm_occupied: bool = False


class BinderSlotFill(BaseModel):
    """Add one owned copy straight into an empty slot."""
    collection_item_id: int = Field(gt=0)
    page: int = Field(ge=1, le=500)
    slot: int = Field(ge=1, le=12)
    expected_revision: str = Field(min_length=64, max_length=64)


class BinderWishClear(BaseModel):
    page: int = Field(ge=1, le=500)
    slot: int = Field(ge=1, le=12)
    expected_revision: str = Field(min_length=64, max_length=64)


class WishTarget(BaseModel):
    """What is wanted: a card, or any card of a species."""
    card_id: Optional[str] = Field(default=None, min_length=1, max_length=255)
    dex_id: Optional[int] = Field(default=None, ge=1, le=1025)
    # Other cards that would do instead of `card_id`: 60 choices in all.
    alternate_card_ids: List[Annotated[str, Field(min_length=1, max_length=255)]] = Field(default_factory=list, max_length=59)
    # Card: any card with its name, or any card of its Pokémon in its set.
    # Species: only cards without, or only with, a mechanic such as ex or V.
    rule: Optional[Literal["name", "set", "normal", "special"]] = None
    variant: Optional[Literal["Normal", "Holo", "Reverse Holo", "First Edition"]] = None
    # The lowest condition that is still acceptable.
    condition: Optional[Literal["Mint", "NM", "LP", "MP", "HP"]] = None

    @model_validator(mode="after")
    def one_target(self):
        if (self.card_id is None) == (self.dex_id is None):
            raise ValueError("Choose either a card or a Pokémon")
        if self.alternate_card_ids and self.card_id is None:
            raise ValueError("Only a wanted card can have alternatives")
        if self.rule and (self.rule in ("name", "set")) != (self.card_id is not None):
            raise ValueError("This rule does not fit what is wanted")
        if self.rule and self.alternate_card_ids:
            raise ValueError("Choose either a rule or a list of cards")
        self.alternate_card_ids = [card_id for card_id in dict.fromkeys(self.alternate_card_ids) if card_id != self.card_id]
        return self


class BinderWishSet(WishTarget, BinderWishClear):
    """Want something in an empty slot."""


class OpenWishSet(WishTarget):
    """Want something outside any binder that several cards satisfy."""

    @model_validator(mode="after")
    def is_open(self):
        if self.card_id and not self.rule and not self.alternate_card_ids:
            raise ValueError("Add one exact card to the wishlist instead")
        return self


class BinderCopyRemoval(BaseModel):
    binder_card_id: int = Field(gt=0)
    # Null selects an unplaced (tray) copy; a value must name that entry's pocket.
    placement_id: Optional[str] = Field(default=None, min_length=36, max_length=36)
    remove_owned_copy: bool = False
    # The binder workspace sends the revision; an explicit per-copy control may omit it.
    expected_revision: Optional[str] = Field(default=None, min_length=64, max_length=64)


class BinderLayoutUndo(BaseModel):
    expected_revision: str = Field(min_length=64, max_length=64)


class BinderCardSwitch(BaseModel):
    card_id: Optional[str] = None
    collection_item_id: Optional[int] = None


class BinderPrintOptimizationApply(BaseModel):
    selected_binder_card_ids: Optional[List[int]] = None


class SortBinderPatch(BaseModel):
    pages: Optional[Dict[str, Any]] = None
    protected: Optional[bool] = None
    ordered: Optional[Any] = None


class SortChoicesUpdate(BaseModel):
    rev: int = Field(ge=0)
    choices: Dict[str, Any] = Field(default_factory=dict)


class SortPlanRequest(BaseModel):
    unit_key: Optional[str] = None


class SortTickUpdate(BaseModel):
    task_id: str
    on: bool
    rev: int = Field(ge=0)


class SortTicksUpdate(BaseModel):
    task_ids: List[str] = Field(min_length=1)
    on: bool = True
    rev: int = Field(ge=0)


class SortCloseRequest(BaseModel):
    stopped: bool = False


class SortOrganiseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    binder_ids: List[StrictInt] = Field(default_factory=list)
    sections: List[str] = Field(default_factory=list)
    special_copy_ids: List[str] = Field(default_factory=list)
    answers: Dict[str, str] = Field(default_factory=dict)
    ordered_swaps: Dict[str, str] = Field(default_factory=dict)
    add_wishes: StrictBool = True


class SortOrganiseTickUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: str
    on: StrictBool
    rev: int = Field(ge=0)


class SortOrganiseFinishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rev: int = Field(ge=0)


class SortSpecialOptionsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: Optional[StrictBool] = None
    ex: Optional[StrictBool] = None
    rare: Optional[StrictBool] = None
    art: Optional[StrictBool] = None
    ace: Optional[StrictBool] = None
    pikachu: Optional[StrictBool] = None
    holo: Optional[StrictBool] = None


class SortOptionsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    special: Optional[SortSpecialOptionsPatch] = None
    character: Optional[StrictBool] = None
    regional: Optional[StrictBool] = None
    wholeFamilies: Optional[StrictBool] = None


class BinderResponse(BaseModel):
    id: int
    name: str
    description: Optional[str] = None
    color: str
    binder_type: str = "collection"
    format: Optional[str] = None
    target_size: Optional[Literal[20, 40, 60]] = None
    icon_pokemon_id: Optional[int] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    card_count: int = 0
    unique_card_count: int = 0
    is_public: bool = False
    show_wishes: bool = True

    class Config:
        from_attributes = True


class DeckCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    binder_type: Literal["deck", "physical_deck"] = "deck"
    target_size: Literal[20, 40, 60] = 60
    description: Optional[str] = None
    format: Literal["Standard", "Expanded", "Unlimited", "Casual"] = "Casual"


class DeckUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=255)
    target_size: Optional[Literal[20, 40, 60]] = None
    description: Optional[str] = None
    format: Optional[Literal["Standard", "Expanded", "Unlimited", "Casual"]] = None
    is_public: Optional[bool] = None


class DeckEntryCreate(BaseModel):
    card_id: str
    required_quantity: int = Field(default=1, ge=1, le=99)
    variant: CollectionVariant | None = None


class DeckEntryUpdate(BaseModel):
    required_quantity: int = Field(ge=1, le=99)


class DeckAllocatedPrintResponse(BaseModel):
    collection_item_id: int
    quantity: int
    condition: str
    variant: CollectionVariant
    lang: str
    printing_details: List[PrintingDetailTagResponse] = Field(default_factory=list)


class DeckEntryResponse(BaseModel):
    id: int
    card_id: str
    variant: CollectionVariant | None = None
    required_quantity: int
    owned_quantity: int = 0
    shortage: int = 0
    reserved_elsewhere: int = 0
    reserved_in_this_deck: int = 0
    allocated_quantity: int = 0
    available_quantity: int = 0
    display_variant: Optional[Dict[str, Any]] = None
    allocated_prints: List[DeckAllocatedPrintResponse] = Field(default_factory=list)
    card: Optional[CardWithSet] = None


class DeckCopyLimitWarning(BaseModel):
    name: str
    quantity: int


class DeckValidationCheck(BaseModel):
    code: str
    status: Literal["pass", "fail", "unavailable"]
    severity: Literal["error", "warning", "info"]
    message: str
    details: Dict[str, Any] = Field(default_factory=dict)


class DeckValidationResponse(BaseModel):
    valid: bool
    errors: List[DeckValidationCheck] = Field(default_factory=list)
    warnings: List[DeckValidationCheck] = Field(default_factory=list)
    checks: List[DeckValidationCheck] = Field(default_factory=list)


class DeckProbabilityAccess(BaseModel):
    count: int
    opening_probability: float
    cards_seen_probability: float


class DeckProbabilityBasicPokemon(BaseModel):
    count: int
    at_least_one: float
    none: float


class DeckProbabilityPrizeRisk(BaseModel):
    at_least_one: float
    all_copies: float
    expected_copies: float


class DeckProbabilityKeyCard(BaseModel):
    name: str
    copies: int
    opening_probability: float
    cards_seen_probability: float
    prize_risk: DeckProbabilityPrizeRisk


class DeckProbabilityResponse(BaseModel):
    deck_size: int
    opening_hand_size: int
    subsequent_draws: int
    cards_seen: int
    prize_count: int
    basic_pokemon: DeckProbabilityBasicPokemon
    outs: Dict[str, DeckProbabilityAccess]
    key_card: Optional[DeckProbabilityKeyCard] = None


class DeckResponse(BaseModel):
    id: int
    name: str
    binder_type: Literal["deck", "physical_deck"] = "deck"
    color: str = "#EE1515"
    icon_pokemon_id: Optional[int] = None
    target_size: Literal[20, 40, 60]
    description: Optional[str] = None
    format: Literal["Standard", "Expanded", "Unlimited", "Casual"] = "Casual"
    is_public: bool = False
    shared_conflict_count: int = 0
    shared_missing_copy_count: int = 0
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    current_card_count: int = 0
    remaining_to_target: int = 0
    over_target_by: int = 0
    missing_copy_count: int = 0
    status: Literal["under", "complete", "over"] = "under"
    composition_counts: Dict[str, int] = Field(default_factory=lambda: {"Pokemon": 0, "Trainer": 0, "Energy": 0, "Other": 0})
    entries: List[DeckEntryResponse] = Field(default_factory=list)
    copy_limit_warnings: List[DeckCopyLimitWarning] = Field(default_factory=list)
    validation: Optional[DeckValidationResponse] = None
    analysis: Optional[Dict[str, Any]] = None


class ProductPurchaseCreate(BaseModel):
    product_name: str
    product_type: Optional[str] = None
    purchase_price: float
    current_value: Optional[float] = None
    sold_price: Optional[float] = None
    purchase_date: date
    sold_date: Optional[date] = None
    lifecycle_status: Literal["sealed", "opened"] = "sealed"
    image_url: Optional[str] = Field(default=None, max_length=2048)
    cardmarket_url: Optional[str] = Field(default=None, max_length=2048)
    notes: Optional[str] = None


class ProductPurchaseBatchCreate(ProductPurchaseCreate):
    quantity: int = Field(default=1, ge=1, le=200)


class ProductPurchaseUpdate(BaseModel):
    product_name: Optional[str] = None
    product_type: Optional[str] = None
    purchase_price: Optional[float] = None
    current_value: Optional[float] = None
    sold_price: Optional[float] = None
    purchase_date: Optional[date] = None
    sold_date: Optional[date] = None
    lifecycle_status: Optional[Literal["sealed", "opened"]] = None
    image_url: Optional[str] = Field(default=None, max_length=2048)
    cardmarket_url: Optional[str] = Field(default=None, max_length=2048)
    notes: Optional[str] = None


class ProductLifecycleBulkUpdate(BaseModel):
    product_ids: List[int] = Field(min_length=1)
    lifecycle_status: Literal["sealed", "opened"]


class ProductCardLinkCreate(BaseModel):
    collection_item_id: int
    quantity: int = Field(default=1, ge=1, le=999)
    notes: Optional[str] = None


class ProductCardBulkLinkCreate(BaseModel):
    items: List[ProductCardLinkCreate] = Field(min_length=1, max_length=200)


class ProductCardSaleCreate(BaseModel):
    quantity: int = Field(default=1, ge=1, le=999)
    sold_price: float = Field(ge=0)
    sold_date: date
    notes: Optional[str] = None


class ProductLedgerEntryCreate(BaseModel):
    entry_type: str = "flat_gain"
    amount: float = Field(ge=0)
    event_date: date
    notes: Optional[str] = None


class ProductLedgerEntryResponse(BaseModel):
    id: int
    product_card_id: Optional[int] = None
    product_id: int
    entry_type: str
    card_id: Optional[str] = None
    original_collection_item_id: Optional[int] = None
    quantity: int
    amount: float
    event_date: date
    product_name: Optional[str] = None
    card_name: Optional[str] = None
    set_id: Optional[str] = None
    card_number: Optional[str] = None
    variant: Optional[CollectionVariant] = None
    printing_details: List[str] = Field(default_factory=list)
    printing_effect: Optional[dict] = None
    condition: Optional[str] = None
    lang: Optional[str] = None
    notes: Optional[str] = None
    created_at: Optional[datetime] = None
    card: Optional[CardWithSet] = None

    class Config:
        from_attributes = True


class ProductCardResponse(BaseModel):
    id: int
    product_id: int
    card_id: Optional[str] = None
    collection_item_id: Optional[int] = None
    initial_quantity: int
    active_quantity: int
    sold_quantity: int
    condition: Optional[str] = None
    variant: CollectionVariant = CollectionVariant.NORMAL
    printing_details: List[str] = Field(default_factory=list)
    printing_effect: Optional[dict] = None
    lang: str = "en"
    purchase_price: Optional[float] = None
    linked_at: Optional[datetime] = None
    live_value: float = 0
    realized_gains: float = 0
    card: Optional[CardWithSet] = None
    ledger_entries: List[ProductLedgerEntryResponse] = Field(default_factory=list)

    class Config:
        from_attributes = True


class ProductPurchaseResponse(BaseModel):
    id: int
    product_name: str
    product_type: Optional[str] = None
    purchase_price: float
    current_value: Optional[float] = None
    sold_price: Optional[float] = None
    purchase_date: date
    sold_date: Optional[date] = None
    lifecycle_status: Literal["sealed", "opened", "sold", "review"]
    batch_id: Optional[str] = None
    image_url: Optional[str] = None
    image_proxy_url: Optional[str] = None
    cardmarket_url: Optional[str] = None
    notes: Optional[str] = None
    created_at: Optional[datetime] = None
    pnl: Optional[float] = None
    pnl_percent: Optional[float] = None
    value_source: Optional[str] = None
    linked_live_value: float = 0
    realized_gains: float = 0
    computed_current_value: Optional[float] = None
    linked_cards_count: int = 0
    active_linked_cards_count: int = 0
    sold_linked_cards_count: int = 0
    product_cards: List[ProductCardResponse] = Field(default_factory=list)
    ledger_entries: List[ProductLedgerEntryResponse] = Field(default_factory=list)

    class Config:
        from_attributes = True


class TradeOutgoingItemCreate(BaseModel):
    collection_item_id: int
    quantity: int = Field(default=1, ge=1, le=999)
    value_per_card: Optional[MoneyInput] = Field(default=None)
    notes: Optional[str] = None


class TradeIncomingItemCreate(BaseModel):
    card_id: str
    quantity: int = Field(default=1, ge=1, le=999)
    condition: str = "NM"
    variant: CollectionVariant = CollectionVariant.NORMAL
    printing_details: List[str] = Field(default_factory=list, max_length=10)
    lang: str = "en"
    value_per_card: Optional[MoneyInput] = Field(default=None)
    purchase_price: Optional[MoneyInput] = Field(default=None)
    notes: Optional[str] = None


class TradeOutgoingItemUpdate(BaseModel):
    trade_item_id: Optional[int] = None
    collection_item_id: Optional[int] = None
    quantity: int = Field(default=1, ge=1, le=999)
    condition: Optional[str] = None
    notes: Optional[str] = None


class TradeIncomingItemUpdate(BaseModel):
    trade_item_id: Optional[int] = None
    card_id: Optional[str] = None
    quantity: int = Field(default=1, ge=1, le=999)
    condition: str = "NM"
    variant: CollectionVariant = CollectionVariant.NORMAL
    printing_details: Optional[List[str]] = Field(default=None, max_length=10)
    lang: str = "en"
    notes: Optional[str] = None


class TradeUpdate(BaseModel):
    partner_name: Optional[str] = None
    trade_date: date
    notes: Optional[str] = None
    outgoing_cash: Optional[MoneyInput] = Field(default=0)
    incoming_cash: Optional[MoneyInput] = Field(default=0)
    outgoing: List[TradeOutgoingItemUpdate] = Field(default_factory=list)
    incoming: List[TradeIncomingItemUpdate] = Field(default_factory=list)


class TradeCreate(BaseModel):
    partner_name: Optional[str] = None
    trade_date: date
    notes: Optional[str] = None
    outgoing_cash: Optional[MoneyInput] = Field(default=0)
    incoming_cash: Optional[MoneyInput] = Field(default=0)
    outgoing: List[TradeOutgoingItemCreate] = Field(default_factory=list)
    incoming: List[TradeIncomingItemCreate] = Field(default_factory=list)


class TradeItemResponse(BaseModel):
    id: int
    trade_id: int
    direction: str
    card_id: Optional[str] = None
    original_collection_item_id: Optional[int] = None
    created_collection_item_id: Optional[int] = None
    product_card_id: Optional[int] = None
    purchase_price: Optional[float] = None
    snapshot_version: int = 0
    quantity: int
    value_per_card: float
    value_total: float
    card_name: Optional[str] = None
    set_id: Optional[str] = None
    card_number: Optional[str] = None
    variant: Optional[CollectionVariant] = None
    printing_details: List[str] = Field(default_factory=list)
    printing_effect: Optional[dict] = None
    condition: Optional[str] = None
    lang: Optional[str] = None
    notes: Optional[str] = None
    created_at: Optional[datetime] = None
    card: Optional[CardWithSet] = None

    class Config:
        from_attributes = True


class TradeResponse(BaseModel):
    id: int
    partner_name: Optional[str] = None
    trade_date: date
    notes: Optional[str] = None
    outgoing_value: float
    incoming_value: float
    value_delta: float
    created_at: Optional[datetime] = None
    items: List[TradeItemResponse] = Field(default_factory=list)

    class Config:
        from_attributes = True


class TradeValuationItem(BaseModel):
    card_id: str
    variant: CollectionVariant = CollectionVariant.NORMAL
    quantity: int = Field(default=1, ge=1, le=999)


class TradeValuationRequest(BaseModel):
    outgoing: List[TradeValuationItem] = Field(default_factory=list)
    incoming: List[TradeValuationItem] = Field(default_factory=list)


class ProfileUpdate(BaseModel):
    is_profile_public: Optional[bool] = None
    public_show_values: Optional[bool] = None
    wishlist_visibility: Optional[Literal["private", "trade_matches", "public"]] = None


class BulkRemoveRequest(BaseModel):
    item_ids: List[Annotated[int, Field(strict=True, gt=0)]] = Field(min_length=1, max_length=500)

    @field_validator('item_ids')
    @classmethod
    def unique_item_ids(cls, values):
        if len(values) != len(set(values)):
            raise ValueError('item_ids must not contain duplicates')
        return values


class CollectionBulkRemoveRequest(BulkRemoveRequest):
    loose_only: bool = False
    expected_loose_copies: Optional[Dict[int, Annotated[int, Field(strict=True, ge=0)]]] = None

    @model_validator(mode="after")
    def loose_selection(self):
        if self.loose_only:
            if self.expected_loose_copies is None:
                raise ValueError("expected_loose_copies is required when loose_only is true")
            if set(self.expected_loose_copies) != set(self.item_ids):
                raise ValueError("expected_loose_copies must match item_ids")
        elif self.expected_loose_copies is not None:
            raise ValueError("expected_loose_copies requires loose_only")
        return self


class BinderEntriesBulkRemoveRequest(BulkRemoveRequest):
    remove_owned_copies: bool = False


class BinderBulkAddItem(BaseModel):
    collection_item_id: Optional[Annotated[int, Field(strict=True, gt=0)]] = None
    card_id: Optional[Annotated[str, Field(strict=True, min_length=1, max_length=200)]] = None
    quantity: Annotated[int, Field(strict=True, ge=1, le=99)]
    variant: Optional[str] = None

    @model_validator(mode="after")
    def one_id_kind(self):
        if (self.collection_item_id is None) == (self.card_id is None):
            raise ValueError("Exactly one of collection_item_id or card_id is required")
        if self.collection_item_id is not None and self.variant is not None:
            raise ValueError("variant is only allowed with card_id")
        if self.variant is not None:
            try:
                normalize_collection_variant(self.variant)
            except ValueError as exc:
                raise ValueError(str(exc)) from exc
        return self


class BinderBulkAddRequest(BaseModel):
    items: List[BinderBulkAddItem] = Field(min_length=1, max_length=500)

    @field_validator('items')
    @classmethod
    def unique_items(cls, values):
        keys = set()
        for item in values:
            if item.collection_item_id is not None:
                key = ('collection_item_id', item.collection_item_id)
            else:
                variant = normalize_collection_variant(item.variant) if item.variant is not None else None
                key = ('card', item.card_id, variant)
            if key in keys:
                raise ValueError('items must not contain duplicates')
            keys.add(key)
        return values


class BinderBulkAddFailure(BaseModel):
    index: int
    detail: str


class BinderBulkAddResponse(BaseModel):
    added: int
    updated: int
    failed: List[BinderBulkAddFailure] = Field(default_factory=list)


class BulkRemoveResponse(BaseModel):
    removed_ids: List[int]
    removed_entries: int
    removed_copies: int
    reduced_ids: List[int] = Field(default_factory=list)


class ConfirmedAssignment(BaseModel):
    assignment_id: Annotated[int, Field(strict=True, gt=0)]
    list_id: Annotated[int, Field(strict=True, gt=0)]
    item_id: Annotated[int, Field(strict=True, gt=0)]
    quantity: Annotated[int, Field(strict=True, gt=0)]


class ReleaseAssignmentsRequest(BulkRemoveRequest):
    assignments: List[ConfirmedAssignment] = Field(min_length=1, max_length=5000)

    @field_validator('assignments')
    @classmethod
    def unique_assignments(cls, values):
        if len({v.assignment_id for v in values}) != len(values):
            raise ValueError('assignments must not contain duplicates')
        return values


class ConfirmedProductLink(BaseModel):
    product_id: Annotated[int, Field(strict=True, gt=0)]
    product_card_id: Annotated[int, Field(strict=True, gt=0)]
    collection_item_id: Annotated[int, Field(strict=True, gt=0)]
    active_quantity: Annotated[int, Field(strict=True, ge=1, le=999)]


class BulkProductUnlinkRequest(BaseModel):
    links: List[ConfirmedProductLink] = Field(min_length=1, max_length=5000)

    @field_validator('links')
    @classmethod
    def unique_product_links(cls, values):
        ids = [link.product_card_id for link in values]
        if len(ids) != len(set(ids)):
            raise ValueError('links must not contain duplicate product_card_id values')
        return values


class BulkProductUnlinkResponse(BaseModel):
    unlinked_ids: List[int]
    unlinked_links: int
    unlinked_copies: int
