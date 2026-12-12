#!/bin/sh
# hob-desktop 容器入口（由 tini -- 拉起）：
# - root 启动（默认）：按 DESKTOP_ALLOW_SUDO（默认 1）配置或移除免密 sudo、以绝不跟随符号链接的方式
#   初始化 /data 持久目录与 /tmp/runtime-hob（0700）属主为 hob:hob，再经 setpriv 降权到 uid 1000
#   启动 desktopd；当 DESKTOP_ALLOW_SUDO=0 时额外附加 --no-new-privs 锁死 setuid 提权。
# - 非 root 启动（如 --user 1000:1000）：跳过 root 步骤直接执行目标命令，保持完全向后兼容。
set -eu

if [ "$#" -eq 0 ]; then
  set -- node /app/desktopd/server.mjs
fi

DATA_DIR="${DESKTOP_DATA:-/data}"
RUNTIME_DIR="${DESKTOP_RUNTIME_DIR:-/tmp/runtime-hob}"
ALLOW_SUDO_RAW="${DESKTOP_ALLOW_SUDO:-1}"
ALLOW_SUDO=1
case "$(printf '%s' "$ALLOW_SUDO_RAW" | tr '[:upper:]' '[:lower:]')" in
  0|false|no|off) ALLOW_SUDO=0 ;;
  1|true|yes|on|"") ALLOW_SUDO=1 ;;
  *)
    echo "entrypoint: 无效的 DESKTOP_ALLOW_SUDO \"$ALLOW_SUDO_RAW\"（只接受 1/0/true/false）" >&2
    exit 1
    ;;
esac

# 逐级安全初始化位于 base 下的相对目录：任何层级遇到符号链接或非目录均告警跳过，绝不跟随 chown/chmod。
safe_ensure_dir_under() {
  _base="$1"
  _rel="$2"
  _mode="${3:-}"

  if [ -L "$_base" ] || [ ! -d "$_base" ]; then
    echo "entrypoint: 基础目录无效或是符号链接，跳过：$_base/$_rel" >&2
    return 0
  fi

  _cur="$_base"
  _old_ifs="$IFS"
  IFS=/
  set -f
  # shellcheck disable=SC2086
  set -- $_rel
  set +f
  IFS="$_old_ifs"

  for _seg in "$@"; do
    [ -n "$_seg" ] || continue
    _cur="$_cur/$_seg"
    if [ -L "$_cur" ]; then
      echo "entrypoint: 拒绝跟随符号链接，跳过：$_cur" >&2
      return 0
    fi
    if [ -e "$_cur" ]; then
      if [ ! -d "$_cur" ]; then
        echo "entrypoint: 路径不是目录，跳过：$_cur" >&2
        return 0
      fi
    else
      mkdir "$_cur" || return 1
    fi
    if [ -L "$_cur" ] || [ ! -d "$_cur" ]; then
      echo "entrypoint: 目录校验失败，跳过：$_cur" >&2
      return 0
    fi
    chown -h hob:hob "$_cur" || return 1
  done

  if [ -n "$_mode" ] && [ ! -L "$_cur" ] && [ -d "$_cur" ]; then
    chmod "$_mode" "$_cur" || return 1
  fi
}

# 安全初始化运行时目录（默认 /tmp/runtime-hob）：遇到符号链接或非目录时移除重建，绝不跟随 chmod/chown。
safe_ensure_runtime_dir() {
  _rt="$1"
  _owner="${2:-}"

  if [ -L "$_rt" ]; then
    echo "entrypoint: 检测到符号链接，移除并重建运行时目录：$_rt" >&2
    rm -f "$_rt" || return 1
  elif [ -e "$_rt" ] && [ ! -d "$_rt" ]; then
    echo "entrypoint: 运行时路径不是目录，移除并重建：$_rt" >&2
    rm -f "$_rt" || return 1
  fi

  if [ ! -e "$_rt" ]; then
    _parent="$(dirname "$_rt")"
    if [ -L "$_parent" ]; then
      echo "entrypoint: 运行时父目录为符号链接，拒绝初始化：$_rt" >&2
      return 1
    fi
    if [ ! -d "$_parent" ]; then
      mkdir -p "$_parent" || return 1
    fi
    mkdir "$_rt" || return 1
  fi

  if [ -L "$_rt" ] || [ ! -d "$_rt" ]; then
    echo "entrypoint: 无法安全初始化运行时目录：$_rt" >&2
    return 1
  fi

  chmod 0700 "$_rt" || return 1
  if [ -n "$_owner" ]; then
    chown -h "$_owner" "$_rt" || return 1
  fi
}

if [ "$(id -u)" -eq 0 ]; then
  if [ "$ALLOW_SUDO" -eq 1 ]; then
    mkdir -p /etc/sudoers.d
    rm -f /etc/sudoers.d/hob
    printf '%s\n' 'hob ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/hob
    chown -h root:root /etc/sudoers.d/hob
    chmod 0440 /etc/sudoers.d/hob
  else
    rm -f /etc/sudoers.d/hob
  fi

  if [ -L "$DATA_DIR" ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过数据目录初始化：$DATA_DIR" >&2
  else
    if [ ! -e "$DATA_DIR" ]; then
      mkdir -p "$DATA_DIR"
    fi
    if [ ! -L "$DATA_DIR" ] && [ -d "$DATA_DIR" ]; then
      chown -h hob:hob "$DATA_DIR"
      safe_ensure_dir_under "$DATA_DIR" "profiles"
      safe_ensure_dir_under "$DATA_DIR" "screen-meta" "0700"
      safe_ensure_dir_under "$DATA_DIR" "files" "0700"
      safe_ensure_dir_under "$DATA_DIR" "home"
      safe_ensure_dir_under "$DATA_DIR" "home/.local/bin"
      safe_ensure_dir_under "$DATA_DIR" "home/.config"
      safe_ensure_dir_under "$DATA_DIR" "home/.local/share"
      safe_ensure_dir_under "$DATA_DIR" "home/.cache"
      safe_ensure_dir_under "$DATA_DIR" "apps/bin"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/debs"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/sources"
      safe_ensure_dir_under "$DATA_DIR" "system-packages/keyrings"

      if [ -L "$DATA_DIR/token" ]; then
        echo "entrypoint: 拒绝跟随符号链接，跳过：$DATA_DIR/token" >&2
      elif [ -f "$DATA_DIR/token" ]; then
        chown -h hob:hob "$DATA_DIR/token" 2>/dev/null || true
        chmod 0600 "$DATA_DIR/token" 2>/dev/null || true
      fi

      if [ ! -L "$DATA_DIR/system-packages" ] && [ -d "$DATA_DIR/system-packages" ]; then
        chown -hRP hob:hob "$DATA_DIR/system-packages" 2>/dev/null || true
      fi
    else
      echo "entrypoint: 数据路径不是目录，跳过初始化：$DATA_DIR" >&2
    fi
  fi

  safe_ensure_runtime_dir "$RUNTIME_DIR" "hob:hob"

  if [ -L /usr/lib/locale ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过：/usr/lib/locale" >&2
  else
    if [ ! -e /usr/lib/locale ]; then
      mkdir -p /usr/lib/locale
    fi
    if [ ! -L /usr/lib/locale ] && [ -d /usr/lib/locale ]; then
      chown -hRP hob:hob /usr/lib/locale 2>/dev/null || true
    fi
  fi

  if [ -L /shared ]; then
    echo "entrypoint: 拒绝跟随符号链接，跳过：/shared" >&2
  elif [ -d /shared ]; then
    chown -h hob:hob /shared 2>/dev/null || true
  fi

  export HOME="$DATA_DIR/home"
  export USER=hob
  export LOGNAME=hob
  export SHELL=/bin/bash
  export XDG_RUNTIME_DIR="$RUNTIME_DIR"

  if [ "$ALLOW_SUDO" -eq 1 ]; then
    exec setpriv --reuid=1000 --regid=1000 --init-groups -- "$@"
  else
    exec setpriv --reuid=1000 --regid=1000 --init-groups --no-new-privs -- "$@"
  fi
fi

safe_ensure_runtime_dir "$RUNTIME_DIR" "" || true
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$RUNTIME_DIR}"
exec "$@"
