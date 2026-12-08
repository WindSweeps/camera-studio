#!/bin/zsh
set -eu
setopt PIPE_FAIL
unsetopt BG_NICE

cd "${0:A:h}"
studio_url=http://127.0.0.1:8765
studio_python=/usr/bin/python3
if [[ -x .venv/bin/python ]]; then
    studio_python=$PWD/.venv/bin/python
fi

studio_ready() {
    /usr/bin/curl --noproxy '*' --silent --fail --max-time 1 "$studio_url/api/sample" |
        "$studio_python" -c 'import json, sys
scene = json.load(sys.stdin)
images = [(c["id"], c["image"]) for c in scene["cameras"]]
sys.exit(0 if images == [("left", "sample-left"), ("right", "sample-right")] else 1)' 2>/dev/null
}

if studio_ready; then
    exec /usr/bin/open "$studio_url"
fi

"$studio_python" server.py --port 8765 &
studio_pid=$!

stop_studio() {
    if kill -0 "$studio_pid" 2>/dev/null; then
        kill "$studio_pid"
        wait "$studio_pid" || true
    fi
}
trap stop_studio EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

deadline=$(( SECONDS + 30 ))
until studio_ready; do
    if ! kill -0 "$studio_pid" 2>/dev/null; then
        wait "$studio_pid"
        exit 1
    fi
    if (( SECONDS >= deadline )); then
        print -u2 '工作台在 30 秒内未能启动，请查看上方服务输出。'
        exit 1
    fi
    sleep 0.2
done

/usr/bin/open "$studio_url"
print '关闭这个终端窗口，或按 Control-C，可以停止本次启动的工作台。'
wait "$studio_pid"
