#!/usr/bin/env bash
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for cand in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$cand" ]; then
      echo "$cand"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    for cand in "$HOME"/.nvm/versions/node/*/bin/node; do
      if [ -x "$cand" ]; then
        echo "$cand"
      fi
    done | tail -n 1
    return 0
  fi
  return 1
}

clean_drag_path() {
  local p="$1"
  p="$(printf '%s' "$p" | sed -e 's/\\ / /g' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$p" in
    \"*\") p="${p#\"}"; p="${p%\"}" ;;
    \'*\') p="${p#\'}"; p="${p%\'}" ;;
  esac
  printf '%s' "$p"
}

NODE_CMD="$(find_node || true)"
if [ -z "$NODE_CMD" ] || [ ! -x "$NODE_CMD" ]; then
  echo "[!] 未检测到可用的 Node.js 运行时，请先安装 Node.js 22+ (如 brew install node)。"
  read -r -p "按回车键退出..." _
  exit 1
fi

echo "================================================================"
echo "  Kimi Code 1.5.x 安装定位、部署状态与自动化校验 (macOS)"
echo "================================================================"
echo ""
echo "[1/5] 重新扫描 Kimi Code.app 实际安装位置..."
if ! "$NODE_CMD" "src/armor_lab.mjs" detect --rescan --strict; then
  read -r -p "未自动定位到 Kimi Code.app，可拖入其路径（直接回车跳过）: " MANUAL_DIR
  MANUAL_DIR="$(clean_drag_path "$MANUAL_DIR")"
  if [ -n "$MANUAL_DIR" ]; then
    "$NODE_CMD" "src/armor_lab.mjs" detect --install-dir "$MANUAL_DIR" --strict || true
  fi
fi

echo ""
echo "[2/5] 离线渲染与配方审计..."
"$NODE_CMD" "src/armor_lab.mjs" render --file "recipes/SYSTEM.armorstrip.md"

echo ""
echo "[3/5] 检查七层状态与最新会话 profile.bind..."
"$NODE_CMD" "src/armor_lab.mjs" layers
echo ""
"$NODE_CMD" "src/armor_lab.mjs" scan

echo ""
echo "[4/5] 全栈只读体检..."
"$NODE_CMD" "src/doctor.mjs"

echo ""
echo "[5/5] 运行自动化单元测试..."
"$NODE_CMD" --test tests/*.test.mjs
RC=$?

echo ""
read -r -p "按回车键退出..." _
exit $RC
