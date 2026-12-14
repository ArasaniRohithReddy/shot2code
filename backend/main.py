# Load environment variables first
from dotenv import load_dotenv

load_dotenv()


from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from config import IS_DEBUG_ENABLED
from deferred_routes import (
    DeferredRouteLoader,
    DeferredRoutesMiddleware,
)
from optional_startup import OptionalStartupTasks
from preview_screenshot import close_screenshot_preview, probe_screenshot_preview
from routes import (
    capabilities,
    design_systems,
    figma,
    history,
    home,
    image_models,
    integrations,
    mcp_registry,
    models,
    providers,
    skills,
    web_search,
)
from uploaded_assets import configure_uploaded_asset_routes

app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
configure_uploaded_asset_routes(app)

DEFERRED_ROUTE_GROUPS = (
    (
        "generation",
        ("routes.generate_code", "routes.ai_review", "routes.opencode_bridge"),
        ("/generate-code", "/api/review/ai", "/api/opencode-bridge"),
    ),
    (
        "project tools",
        (
            "routes.design_assets",
            "routes.github_repository",
            "routes.screenshot",
            "routes.url_design_inspector",
            "routes.export",
            "routes.project_context",
            "routes.storybook_context",
        ),
        (
            "/api/design-assets",
            "/api/github-repository",
            "/api/design-inspector",
            "/api/screenshot",
            "/api/export",
            "/api/project-context",
            "/api/storybook-context",
        ),
    ),
    (
        "evaluation",
        (
            "routes.evals",
            "routes.prompt_reports",
            "routes.agent_runs",
            "routes.eval_sets",
        ),
        (
            "/eval_input_files",
            "/evals",
            "/openai-input-compare",
            "/run_evals",
            "/run_evals_stream",
            "/models",
            "/best-of-n-evals",
            "/output_folders",
            "/prompt-reports",
            "/agent-runs",
            "/eval-sets",
            "/eval-sessions",
        ),
    ),
)

# The packaged shell starts polling health as soon as it spawns the frozen
# backend. Chromium/SDK process creation can briefly monopolize a Windows event
# loop while antivirus scans new binaries, so let core health and initial
# history restore win that race before optional discovery begins.
OPTIONAL_DISCOVERY_START_DELAY_SECONDS = 5.0
optional_startup_tasks = OptionalStartupTasks(
    start_delay_seconds=OPTIONAL_DISCOVERY_START_DELAY_SECONDS
)
deferred_route_loaders: list[DeferredRouteLoader] = []
for group_name, module_names, path_prefixes in DEFERRED_ROUTE_GROUPS:
    loader = DeferredRouteLoader(module_names, name=group_name)
    deferred_route_loaders.append(loader)
    app.add_middleware(
        DeferredRoutesMiddleware,
        router_app=app,
        loader=loader,
        path_prefixes=path_prefixes,
    )
app.state.deferred_route_loaders = tuple(deferred_route_loaders)


@app.on_event("startup")
async def log_debug_mode() -> None:
    debug_status = "ENABLED" if IS_DEBUG_ENABLED else "DISABLED"
    print(f"Backend startup complete. Debug mode is {debug_status}.")


@app.on_event("startup")
async def start_optional_discovery() -> None:
    from copilot_auth import probe_copilot_auth
    from opencode_client import probe_opencode

    optional_startup_tasks.start(
        "screenshot preview probe",
        probe_screenshot_preview,
        # Longer than the backend's own launch budget so cancellation never
        # turns a slow first-run antivirus scan into a false unavailable state.
        timeout_seconds=180,
    )
    optional_startup_tasks.start(
        "Copilot authentication probe",
        probe_copilot_auth,
        timeout_seconds=35,
    )
    optional_startup_tasks.start(
        "OpenCode local service probe",
        probe_opencode,
        # One bounded localhost GET; the catalog route re-probes on demand
        # when this warm-up found nothing (service started later).
        timeout_seconds=10,
    )


@app.on_event("shutdown")
async def stop_optional_discovery() -> None:
    from copilot_login import login_manager

    await optional_startup_tasks.close()
    # A delegated CLI sign-in must never outlive the backend that started it.
    await login_manager.close()
    await close_screenshot_preview()

# Configure CORS settings
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Add routes
app.include_router(home.router)
app.include_router(capabilities.router)
app.include_router(models.router)
app.include_router(image_models.router)
app.include_router(integrations.router)
app.include_router(web_search.router)
app.include_router(mcp_registry.router)
app.include_router(providers.router)
app.include_router(skills.router)
app.include_router(design_systems.router)
app.include_router(figma.router)
app.include_router(history.router)
