"""The API schema, which /docs is drawn from, must build from every registered route."""
from api.main import app


def test_schema_builds_from_every_route():
    app.openapi_schema = None
    assert app.openapi()["paths"]
