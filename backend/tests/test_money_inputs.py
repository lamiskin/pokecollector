"""Money a client sends must be a finite, non-negative number."""

import unittest

try:
    from fastapi import FastAPI
    from fastapi.exceptions import RequestValidationError
    from fastapi.testclient import TestClient

    from schemas import (
        CardManualValueUpdate,
        CollectionItemCreate,
        CollectionItemUpdate,
        TradeIncomingItemCreate,
        WishlistItemCreate,
        WishlistItemUpdate,
    )
    from services.validation_errors import validation_error_response

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "FastAPI dependencies are not installed")
class MoneyInputTests(unittest.TestCase):
    def test_requests_reject_unusable_amounts(self):
        cases = [
            (CollectionItemCreate, "purchase_price"),
            (CollectionItemUpdate, "purchase_price"),
            (WishlistItemCreate, "price_alert_above"),
            (WishlistItemCreate, "price_alert_below"),
            (WishlistItemUpdate, "price_alert_above"),
            (WishlistItemUpdate, "price_alert_below"),
            (CardManualValueUpdate, "manual_value_override"),
            (TradeIncomingItemCreate, "value_per_card"),
            (TradeIncomingItemCreate, "purchase_price"),
        ]
        for model, field in cases:
            app = FastAPI()
            app.add_exception_handler(RequestValidationError, validation_error_response)

            def receive(body):
                return {"value": getattr(body, field)}

            receive.__annotations__["body"] = model
            app.post("/")(receive)
            client = TestClient(app, raise_server_exceptions=False)

            def send(raw):
                return client.post(
                    "/", content='{"card_id": "sv1-1_en", "%s": %s}' % (field, raw),
                    headers={"Content-Type": "application/json"},
                )

            for raw in ("-0.01", "NaN", "Infinity", "-Infinity", "1e999"):
                with self.subTest(model=model.__name__, field=field, value=raw):
                    self.assertEqual(send(raw).status_code, 422)
            for raw, value in (("0", 0), ("12.5", 12.5), ("null", None)):
                with self.subTest(model=model.__name__, field=field, value=raw):
                    response = send(raw)
                    self.assertEqual((response.status_code, response.json()), (200, {"value": value}))


if __name__ == "__main__":
    unittest.main()
