#!/usr/bin/env bash
# Linux 依赖安装：图片转码用的 Pillow/pillow-heif，以及 Hermes 本地 STT（faster-whisper）。
# 全部装进项目目录内，不改动系统 Python。
#
#   bash scripts/setup-linux-deps.sh            # 两者都装
#   bash scripts/setup-linux-deps.sh images     # 只装 Pillow（HEIC 转 JPEG）
#   bash scripts/setup-linux-deps.sh stt        # 只装 faster-whisper + 模型
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WHAT="${1:-all}"
SYS_PY="${SYS_PYTHON:-/usr/bin/python3}"

install_images() {
  echo "==> Pillow + pillow-heif -> $ROOT/.pydeps"
  "$SYS_PY" -m pip install --quiet --upgrade --target "$ROOT/.pydeps" pillow pillow-heif
}

install_stt() {
  echo "==> faster-whisper venv -> $ROOT/.stt-venv"
  "$SYS_PY" -m venv "$ROOT/.stt-venv"
  "$ROOT/.stt-venv/bin/pip" install --quiet --upgrade pip
  "$ROOT/.stt-venv/bin/pip" install --quiet faster-whisper

  echo "==> model faster-whisper-small -> $ROOT/stt/models"
  HF_HOME="$ROOT/stt" HF_HUB_CACHE="$ROOT/stt/models" \
    "$ROOT/.stt-venv/bin/python" - <<'PY'
from huggingface_hub import snapshot_download
print(snapshot_download("Systran/faster-whisper-small"))
PY

  echo
  echo "把下面这行加进 ~/.hermes/.env，Hermes 就能用本地 STT："
  echo "HERMES_LOCAL_STT_COMMAND=$ROOT/.stt-venv/bin/python $ROOT/stt/whisper_transcribe.py {input_path} {output_dir} {language} {model}"
}

case "$WHAT" in
  all) install_images; install_stt ;;
  images) install_images ;;
  stt) install_stt ;;
  *) echo "用法: $0 [all|images|stt]" >&2; exit 2 ;;
esac
