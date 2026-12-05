import os
import pathlib
import sys

sys.path.append(str(pathlib.Path(__file__).parent.absolute()))

# Optional dev config: backend/.env is gitignored and absent for end users, so
# this is a no-op unless a developer drops one next to this file. Real process
# environment variables always win (override=False).
from dotenv import load_dotenv

load_dotenv(pathlib.Path(__file__).parent / ".env", override=False)

import uvicorn

from core.logging import read_local_conf_log_level, setup_logging

# 初始化日志配置（RV_LOG_LEVEL 优先于用户 conf.yml 里的 log_level）
log_path = pathlib.Path(__file__).parent.parent / "log"
setup_logging(log_path, conf_log_level=os.getenv("RV_LOG_LEVEL") or read_local_conf_log_level())

from api import create_app

app = create_app()


if __name__ == '__main__':
    host = os.getenv("RV_HOST", "0.0.0.0")
    port = int(os.getenv("RV_PORT", "12345"))
    log_level = os.getenv("RV_LOG_LEVEL", "warning")
    reload_enabled = os.getenv("RV_RELOAD", "").strip().lower() in ("1", "true", "yes", "on")
    # RVBASE003: keep packaged desktop backend startup single-process.
    # Do not add uvicorn reload here; it spawns a child server process and breaks LAN access to 12345.
    # Local hot reload stays opt-in via RV_RELOAD in backend/.env (never hardcoded).
    run_kwargs = dict(app='app:app', host=host, port=port, log_level=log_level)
    if reload_enabled:
        # uvicorn errors if reload_dirs/reload_includes are passed without reload=True.
        run_kwargs.update(
            reload=True,
            reload_dirs=str(pathlib.Path(__file__).parent),
            reload_includes=['conf.yml', '*.py'],
        )
    uvicorn.run(**run_kwargs)
