"""AGIS transport to the user's existing Hermes Gateway. Never constructs AIAgent."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sys
import threading
import time

for stream in (sys.stdin, sys.stdout, sys.stderr):
    stream.reconfigure(encoding="utf-8", errors="strict")
HOME = Path(os.environ["LOCALAPPDATA"]) / "hermes"
sys.path.insert(0, str(HOME / "hermes-agent"))
os.environ["HERMES_HOME"] = str(HOME)
os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
with contextlib.redirect_stdout(sys.stderr):
    import hermes_bootstrap
    from hermes_cli.gateway_runtime import discover_gateway_endpoint
    from hermes_cli.gateway_client import connect_gateway


def emit(event_type, **values):
    print(json.dumps({"type": event_type, **values}, ensure_ascii=False), flush=True)


def save(file, data):
    file.parent.mkdir(parents=True, exist_ok=True)
    temp = file.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, file)


async def run(request):
    # Files are chosen by the Node host, never by model output.
    state_file = Path(request["state_file"])
    binding_file = Path(request["binding_file"])
    state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    binding = json.loads(binding_file.read_text(encoding="utf-8")) if binding_file.exists() else {}
    discovery = discover_gateway_endpoint(HOME, timeout=5)
    if discovery.state != "ready" or discovery.endpoint is None:
        raise RuntimeError("Hermes Gateway 未就绪；请启动 Hermes。未使用替代实例。")
    commands = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def reader():
        for line in sys.stdin:
            try:
                value = json.loads(line)
            except ValueError:
                continue
            loop.call_soon_threadsafe(commands.put_nowait, value)
        loop.call_soon_threadsafe(commands.put_nowait, {"type": "stop"})

    threading.Thread(target=reader, daemon=True).start()
    def stop_queued():
        stopped = False
        while not commands.empty():
            stopped = commands.get_nowait().get("type") == "stop" or stopped
        return stopped

    async with connect_gateway(endpoint=discovery.endpoint) as client:
        if stop_queued():
            emit("result", ok=False, text="", outcome="interrupted", error="已停止，未创建回合")
            return
        sid = state.get("session_id") or binding.get("session_id")
        if sid:
            snapshot = await client.rpc("session.resume", session_id=sid)
        else:
            workspace = request.get("workspace_path")
            title = "AGIS · " + (Path(workspace).name if workspace else "工作会话") + " · " + request["input_id"][:12]
            snapshot = await client.rpc("session.create", source="gui", title=title,
                                        request_id=request["input_id"], follow_profile_config=True,
                                        **({"cwd": workspace, "cwd_explicit": True} if workspace else {}))
        sid = snapshot["session_id"]
        state["session_id"] = sid
        save(state_file, state)
        info = snapshot.get("info", {})
        save(binding_file, {"session_id": sid, "profile_home": str(HOME), "model": info.get("model"), "cwd": info.get("cwd")})
        emit("native_session", sessionId=sid, model=info.get("model"), cwd=info.get("cwd"),
             profile=info.get("profile_name"), gateway=discovery.endpoint.api_origin)
        # Reuse the durable input ID if an earlier submit response was lost. Never replay
        # a recorded admission, even after a client crash or model error.
        admission = state.get("admission_id")
        if not admission:
            await asyncio.sleep(0)
            if stop_queued():
                emit("result", ok=False, text="", outcome="interrupted", sessionId=sid, error="已停止，未提交请求")
                return
            if snapshot.get("running") or any(p.get("status") in ("queued", "started", "unknown") for p in snapshot.get("pending", [])):
                raise RuntimeError("该 Hermes 会话还有未结束回合，请先在 Hermes 中核查，不自动追加或重发")
            state["submission_attempted"] = True
            save(state_file, state)
            receipt = await client.rpc("prompt.submit", session_id=sid,
                                       input_id=request["input_id"], text=request["message"])
            admission = receipt.get("admission_id")
            if not admission:
                raise RuntimeError("Hermes 未返回持久回执；结果未知，不自动重发")
            state["admission_id"] = admission
            save(state_file, state)
        emit("status", text="Hermes 已接收任务，正在处理")
        pending = {}
        stopping = False
        cancel_at = None

        def process_event(params):
            if params.get("session_id") != sid:
                return
            kind = params.get("type")
            payload = params.get("payload", {})
            event_admission = params.get("admission_id") or payload.get("admission_id")
            if event_admission and event_admission != admission:
                return
            generation = params.get("execution_generation", payload.get("execution_generation"))
            if kind in ("tool.start", "tool.complete"):
                emit("log", text=("开始工具：" if kind == "tool.start" else "工具完成：")
                     + str(payload.get("tool_name") or payload.get("name") or "tool"))
            elif kind == "status.update":
                emit("status", text=str(payload.get("text", ""))[:1500])
            elif kind == "message.delta":
                # Only public assistant text. Reasoning payloads are deliberately omitted.
                text = payload.get("text") or payload.get("delta")
                if isinstance(text, str) and payload.get("channel") not in ("analysis", "reasoning"):
                    emit("native_delta", text=text)
            elif kind in ("approval.request", "clarify.request"):
                pid = payload.get("prompt_id")
                if pid and generation is not None:
                    pending[pid] = {"kind": kind.split(".")[0], "generation": generation}
                    emit("native_request", promptId=pid, kind=pending[pid]["kind"],
                         text=(str(payload.get("question") or payload.get("description") or payload.get("text") or "Hermes 需要你的回应")
                               + ("\n" + str(payload["command"]) if payload.get("command") else ""))[:5000],
                         choices=payload.get("choices") or [])
            elif kind in ("approval.settled", "clarify.settled"):
                pid = payload.get("prompt_id")
                pending.pop(pid, None)
                emit("native_settled", promptId=pid)
            elif kind == "session.replay_gap":
                emit("status", text="Hermes 事件存在缺口，正在以持久回执核对状态")

        for prompt in snapshot.get("prompts", []):
            process_event({"session_id": sid, "type": prompt.get("kind", "") + ".request",
                           "payload": prompt, "execution_generation": prompt.get("execution_generation")})
        while True:
            while not client.events.empty():
                frame = client.events.get_nowait()
                if isinstance(frame, Exception):
                    raise frame
                process_event(frame.get("params", {}))
            while not commands.empty():
                command = commands.get_nowait()
                if command.get("type") == "stop" and not stopping:
                    stopping = True
                    cancel_at = time.monotonic()
                    await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
                    emit("status", text="已向本回合发送停止请求，等待 Hermes 确认")
                elif command.get("type") == "respond" and not stopping:
                    pid = command.get("prompt_id")
                    prompt = pending.get(pid)
                    if not prompt:
                        emit("response_ack", requestId=command.get("request_id"), ok=False, error="问题已失效，请刷新状态")
                        continue
                    try:
                        answer = str(command.get("answer", ""))
                        await client.rpc(prompt["kind"] + ".respond", session_id=sid,
                                         execution_generation=prompt["generation"], prompt_id=pid,
                                         **({"choice": answer} if prompt["kind"] == "approval" else {"answer": answer}))
                        emit("response_ack", requestId=command.get("request_id"), ok=True)
                    except Exception:
                        emit("response_ack", requestId=command.get("request_id"), ok=False, error="Hermes 未接受回应，请核查该会话")
            receipt = await client.rpc("prompt.receipt", session_id=sid, admission_id=admission, include_result=True)
            if receipt.get("status") == "terminal":
                result = receipt.get("result") or {}
                outcome = receipt.get("outcome")
                state["outcome"] = outcome
                save(state_file, state)
                emit("result", ok=outcome == "completed" and not result.get("failed"),
                     text=str(result.get("final_response") or ""), outcome=outcome,
                     sessionId=sid, admissionId=admission,
                     error=None if outcome == "completed" else str(result.get("error") or "Hermes 回合未完成"))
                return
            if cancel_at is not None and time.monotonic() - cancel_at > 12:
                raise RuntimeError("Hermes 尚未确认停止；请在 Hermes 会话中核查，不自动重发任务")
            await asyncio.sleep(0.3)


async def cleanup(request):
    file = Path(request["state_file"])
    if not file.exists():
        return
    state = json.loads(file.read_text(encoding="utf-8"))
    if not state.get("admission_id"):
        if state.get("submission_attempted"):
            raise RuntimeError("Hermes 请求接收状态未知")
        return
    discovery = discover_gateway_endpoint(HOME, timeout=5)
    if discovery.endpoint is None:
        raise RuntimeError("无法确认原生回合已停止")
    async with connect_gateway(endpoint=discovery.endpoint) as client:
        status = await client.rpc("prompt.receipt", session_id=state["session_id"], admission_id=state["admission_id"])
        if status.get("status") != "terminal":
            await client.rpc("prompt.cancel", session_id=state["session_id"], admission_id=state["admission_id"])
            for _ in range(20):
                status = await client.rpc("prompt.receipt", session_id=state["session_id"], admission_id=state["admission_id"])
                if status.get("status") == "terminal":
                    return
                await asyncio.sleep(0.25)
            raise RuntimeError("Hermes 尚未确认停止")


if __name__ == "__main__":
    request = None
    try:
        request = json.loads(sys.stdin.readline())
        if request.get("cleanup_only") is True:
            asyncio.run(cleanup(request))
            emit("cleanup_requested")
        else:
            asyncio.run(run(request))
    except Exception as error:
        uncertain = False
        if request:
            try:
                asyncio.run(cleanup(request))
            except Exception:
                uncertain = True
        emit("bridge_error", error=str(error)[:1500], stopUnconfirmed=uncertain)
        sys.exit(1)
