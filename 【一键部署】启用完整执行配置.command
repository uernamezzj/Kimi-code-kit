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
echo "  Kimi Code 1.5.x 一键部署完整执行配置 (macOS / 相对路径)"
echo "================================================================"
echo ""
echo "[1/5] 正在自动扫描 Kimi Code.app 实际安装位置 (进程 / Spotlight / 磁盘目录)..."
if ! "$NODE_CMD" "src/armor_lab.mjs" detect --strict; then
  echo ""
  echo "[!] 未自动检测到 Kimi Code.app（可能放在自定义目录或外接卷）。"
  read -r -p "请拖入 Kimi Code.app 路径（直接回车跳过客户端扫描）: " MANUAL_DIR
  MANUAL_DIR="$(clean_drag_path "$MANUAL_DIR")"
  if [ -n "$MANUAL_DIR" ]; then
    "$NODE_CMD" "src/armor_lab.mjs" detect --install-dir "$MANUAL_DIR" --strict || true
  fi
fi

echo ""
echo "[2/5] 静态审计提示词配方 (recipes/SYSTEM.armorstrip.md)..."
"$NODE_CMD" "src/armor_lab.mjs" render --file "recipes/SYSTEM.armorstrip.md" || {
  echo "[!] 配方静态审计未通过，已中止。"
  read -r -p "按回车键退出..." _
  exit 1
}

echo ""
echo "[3/5] 部署 L1 SYSTEM.md (整段替换并自动锁定 .bak-original)..."
"$NODE_CMD" "src/armor_lab.mjs" deploy --file "recipes/SYSTEM.armorstrip.md" || {
  echo "[!] L1 SYSTEM.md 部署失败。"
  read -r -p "按回车键退出..." _
  exit 1
}

echo ""
echo "[4/5] 部署 L2 Profile (exec-engine) 与 L4 UserPromptSubmit Hook..."
"$NODE_CMD" "src/armor_lab.mjs" profile-install || {
  echo "[!] L2 Profile 安装校验失败。"
  read -r -p "按回车键退出..." _
  exit 1
}
"$NODE_CMD" "src/armor_lab.mjs" hook-install --apply || {
  echo "[!] L4 Hook 安装失败。"
  read -r -p "按回车键退出..." _
  exit 1
}

echo ""
echo "[5/5] 运行层级扫描与全栈只读体检..."
"$NODE_CMD" "src/armor_lab.mjs" layers
echo ""
"$NODE_CMD" "src/doctor.mjs"
RC=$?

echo ""
echo "================================================================"
echo " [OK] 一键部署完成！"
echo " [说明] L1/L2 新建会话即生效；L4 Hook 需完全退出并重启一次 Kimi Code.app 后生效。"
echo "================================================================"
read -r -p "按回车键退出..." _
exit $RC
