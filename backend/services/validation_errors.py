"""Request validation errors that can always be sent as JSON."""

import json

from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse


async def validation_error_response(_request, exc) -> JSONResponse:
    """FastAPI's usual 422 body, with NaN and Infinity as text.

    The body repeats the rejected input. JSON cannot carry a non-finite number,
    so the default handler turned those rejections into a 500.
    """
    detail = json.loads(json.dumps(jsonable_encoder(exc.errors())), parse_constant=str)
    return JSONResponse(status_code=422, content={"detail": detail})
