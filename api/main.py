from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from api.routers import assist, workspace, settings, harnesses, images, git, export, plan_threads, plans, review, review_fixes, review_rulings, review_runs, review_threads

app = FastAPI(title="SLM Writing Engine API")

app.add_middleware(
    CORSMiddleware,
    # Local backend: only the dev/UI origins (any localhost port covers the
    # Vite dev server and e2e ports) and Tauri webview origins may call the
    # API — a wildcard here would let any visited website drive destructive
    # endpoints (restore, delete, commit) while the backend is running.
    allow_origin_regex=r"^(https?://(localhost|127\.0\.0\.1)(:\d+)?|tauri://localhost|https://tauri\.localhost)$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # Export downloads carry their filename and warnings in headers.
    expose_headers=["Content-Disposition", "X-Export-Warnings"],
)

app.include_router(assist.router)
app.include_router(review.router)
app.include_router(review_runs.router)
app.include_router(review_threads.router)
app.include_router(review_fixes.router)
app.include_router(review_rulings.router)
app.include_router(workspace.router)
app.include_router(plans.router)
app.include_router(plan_threads.router)
app.include_router(git.router)
app.include_router(settings.router)
app.include_router(harnesses.router)
app.include_router(images.router)
app.include_router(export.router)

from fastapi import APIRouter
from api.routers.review import (
    clear_sanitization_cache_endpoint,
    get_sanitization_cache_status,
    get_sanitization_logs,
    stop_review_generation,
)
review_compat_router = APIRouter(prefix="/api/review", tags=["review-compat"])
review_compat_router.add_api_route("/clear-sanitization-cache", clear_sanitization_cache_endpoint, methods=["POST"])
review_compat_router.add_api_route("/sanitization-cache-status", get_sanitization_cache_status, methods=["GET"])
review_compat_router.add_api_route("/sanitization-logs", get_sanitization_logs, methods=["GET"])
review_compat_router.add_api_route("/stop/{session_id}", stop_review_generation, methods=["POST"])
app.include_router(review_compat_router)

@app.get("/")
def root():
    return {"message": "SLM Writing Engine API is running"}
