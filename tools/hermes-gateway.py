"""AGIS transport to the user's existing Hermes Gateway. Never constructs AIAgent."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sqlite3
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


class PromptGenerations:
    """Keep response authority bound to the generation originally shown to the user."""
    def __init__(self):
        self.pending = {}
        self.highest = {}

    @staticmethod
    def valid_generation(value):
        return type(value) is int and 0 <= value <= 9007199254740991

    def request(self, pid, kind, generation):
        if not isinstance(pid, str) or not pid or not self.valid_generation(generation):
            return False
        if generation <= self.highest.get(pid, -1):
            return False
        self.highest[pid] = generation
        self.pending[pid] = {"kind": kind, "generation": generation}
        return True

    def settle(self, pid, generation):
        if not isinstance(pid, str) or not pid or not self.valid_generation(generation):
            return False
        highest = self.highest.get(pid, -1)
        if generation < highest or (generation == highest and pid not in self.pending):
            return False
        self.highest[pid] = generation
        self.pending.pop(pid, None)
        return True

    def response(self, command):
        pid = command.get("prompt_id")
        generation = command.get("execution_generation")
        if not isinstance(pid, str) or not self.valid_generation(generation):
            return None
        prompt = self.pending.get(pid)
        if (prompt is None or type(generation) is not type(prompt["generation"])
                or generation != prompt["generation"]):
            return None
        return dict(prompt)


def canonical_workspace(value):
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise RuntimeError("Hermes 工作目录缺失或不是绝对路径")
    try:
        root = Path(value).resolve(strict=True)
        if not root.is_dir():
            raise ValueError("not a directory")
    except (OSError, ValueError) as error:
        raise RuntimeError("Hermes 工作目录不存在或不可核验") from error
    return str(root)


def read_session_identity(home, session_id, expected_profile=None):
    """Read the stable local route for one native session from Hermes state, read-only."""
    if not isinstance(session_id, str) or not session_id:
        raise RuntimeError("Hermes 会话标识缺失，无法建立工具绑定")
    database = Path(home) / "state.db"
    try:
        if not database.is_file():
            raise OSError("missing state database")
        uri = database.resolve().as_uri() + "?mode=ro"
        connection = sqlite3.connect(uri, uri=True, timeout=2)
        try:
            connection.row_factory = sqlite3.Row
            row = connection.execute(
                "SELECT session_key, cwd, profile_name FROM sessions WHERE id = ?",
                (session_id,),
            ).fetchone()
        finally:
            connection.close()
    except (OSError, sqlite3.Error) as error:
        raise RuntimeError("Hermes 本地会话身份不可核验") from error
    if row is None:
        raise RuntimeError("Hermes 本地会话身份不存在")
    session_key = row["session_key"]
    profile = row["profile_name"] or expected_profile
    if not isinstance(session_key, str) or not session_key:
        raise RuntimeError("Hermes 稳定 session_key 缺失")
    if not isinstance(profile, str) or not profile:
        raise RuntimeError("Hermes profile 身份缺失")
    if expected_profile and profile != expected_profile:
        raise RuntimeError("Hermes profile 身份与本地会话记录不一致")
    return {"sessionKey": session_key, "workspaceRoot": row["cwd"], "profile": profile}


def validate_snapshot_workspace(snapshot, workspace_path, binding, expected_sid=None):
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("session_id"), str) or not snapshot["session_id"]:
        raise RuntimeError("Hermes 未返回原生会话标识")
    if expected_sid is not None and snapshot["session_id"] != expected_sid:
        raise RuntimeError("Hermes 恢复会话标识漂移")
    actual = canonical_workspace(snapshot.get("info", {}).get("cwd"))
    for expected in ([workspace_path] if workspace_path is not None else []) + ([binding.get("cwd")] if binding else []):
        if os.path.normcase(canonical_workspace(expected)) != os.path.normcase(actual):
            raise RuntimeError("Hermes 实际工作目录与冻结目录或既有绑定不一致")
    if binding.get("session_id") and binding["session_id"] != snapshot["session_id"]:
        raise RuntimeError("Hermes 会话与既有绑定不一致，未覆盖旧证据")
    return actual


def validate_recovery_state(state):
    if not isinstance(state, dict):
        raise RuntimeError("Hermes 持久回执损坏")
    if state.get("admission_id") and not state.get("session_id"):
        raise RuntimeError("原回合缺少会话标识，结果未知，不创建替代会话")
    if state.get("submission_attempted") and not state.get("admission_id"):
        raise RuntimeError("原请求接收状态未知，不自动重新提交")


def validate_original_receipt(receipt, sid, admission, state=None):
    if (not isinstance(receipt, dict) or receipt.get("admission_id") != admission
            or not isinstance(receipt.get("ref"), dict) or receipt["ref"].get("session_id") != sid):
        raise RuntimeError("Hermes 权威回执不属于原会话与原请求")
    if state is not None:
        if state.get("authority_epoch") is not None and state["authority_epoch"] != receipt.get("authority_epoch"):
            raise RuntimeError("Hermes 原回合权威版本不一致")
        if PromptGenerations.valid_generation(state.get("execution_generation")) and (
                not PromptGenerations.valid_generation(receipt.get("execution_generation"))
                or state["execution_generation"] != receipt["execution_generation"]):
            raise RuntimeError("Hermes 回执执行代次与原回合冻结代次不一致")
    return receipt


async def open_native_session(client, request, state, binding):
    validate_recovery_state(state)
    sid = state.get("session_id") or binding.get("session_id")
    if sid:
        snapshot = await client.rpc("session.resume", session_id=sid)
    else:
        workspace = request.get("workspace_path")
        title = "AGIS · " + (Path(workspace).name if workspace else "工作会话") + " · " + request["input_id"][:12]
        snapshot = await client.rpc("session.create", source="gui", title=title,
                                    request_id=request["input_id"], follow_profile_config=True,
                                    **({"cwd": workspace, "cwd_explicit": True} if workspace else {}))
    actual = validate_snapshot_workspace(snapshot, request.get("workspace_path"), binding, sid)
    return snapshot["session_id"], snapshot, actual


async def admit_original_prompt(client, request, state, snapshot, save_state):
    validate_recovery_state(state)
    if state.get("admission_id"):
        return state["admission_id"]
    if snapshot.get("running") or any(p.get("status") in ("queued", "started", "unknown") for p in snapshot.get("pending", [])):
        raise RuntimeError("该 Hermes 会话还有未结束回合，不自动追加或重发")
    state["submission_attempted"] = True
    save_state(state)
    receipt = await client.rpc("prompt.submit", session_id=state["session_id"], input_id=request["input_id"], text=request["message"])
    admission = receipt.get("admission_id")
    if not isinstance(admission, str) or not admission:
        raise RuntimeError("Hermes 未返回持久回执；结果未知，不自动重发")
    validate_original_receipt(receipt, state["session_id"], admission)
    state["admission_id"] = admission
    if PromptGenerations.valid_generation(receipt.get("authority_epoch")):
        state["authority_epoch"] = receipt["authority_epoch"]
    if PromptGenerations.valid_generation(receipt.get("execution_generation")):
        state["execution_generation"] = receipt["execution_generation"]
    save_state(state)
    return admission


async def read_existing_native_receipt(client, request, state, binding, gateway_instance=None):
    validate_recovery_state(state)
    sid, admission = state.get("session_id"), state.get("admission_id")
    if not sid or not admission:
        raise RuntimeError("原生恢复检查缺少原会话或原请求标识")
    if state.get("gateway_instance_id") and state["gateway_instance_id"] != gateway_instance:
        raise RuntimeError("Hermes Gateway 实例已变化，保留未知状态")
    snapshot = await client.rpc("session.resume", session_id=sid)
    actual = validate_snapshot_workspace(snapshot, request.get("workspace_path"), binding, sid)
    receipt = validate_original_receipt(await client.rpc("prompt.receipt", session_id=sid, admission_id=admission), sid, admission, state)
    return sid, admission, actual, receipt


def format_native_proof(receipt, sid, admission, actual, gateway_instance, allow_generationless=False):
    result = {"ok": False, "status": "unknown", "sessionId": sid, "admissionId": admission, "workspaceRoot": actual}
    if isinstance(gateway_instance, str) and gateway_instance:
        result["gatewayInstanceId"] = gateway_instance
    for source, target in (("authority_epoch", "gatewayEpoch"), ("execution_generation", "executionGeneration")):
        if PromptGenerations.valid_generation(receipt.get(source)):
            result[target] = receipt[source]
    if all(key in result for key in ("gatewayInstanceId", "gatewayEpoch")) and ("executionGeneration" in result or allow_generationless) and receipt.get("status") in ("queued", "started", "unknown", "terminal"):
        result.update(ok=receipt["status"] != "unknown", status=receipt["status"], outcome=receipt.get("outcome"))
    return result


async def await_started_receipt(client, sid, admission, state, max_polls=40, wait=None):
    """Wait until the submitted admission has an explicit started generation."""
    wait = wait or asyncio.sleep
    for attempt in range(max(1, min(40, max_polls))):
        receipt = validate_original_receipt(
            await client.rpc("prompt.receipt", session_id=sid, admission_id=admission),
            sid, admission, state,
        )
        status = receipt.get("status")
        if status == "started":
            if (not PromptGenerations.valid_generation(receipt.get("authority_epoch"))
                    or not PromptGenerations.valid_generation(receipt.get("execution_generation"))):
                raise RuntimeError("Hermes started 回执缺少权威代次，不能启用工具")
            return receipt
        if status != "queued":
            raise RuntimeError("Hermes 回合未进入可绑定执行状态")
        if attempt + 1 < max(1, min(40, max_polls)):
            await wait(0.25)
    raise RuntimeError("Hermes 回合尚未取得 started 权威回执")


async def wait_for_handshake_command(commands, expected, admission=None, timeout=10, wait=None):
    """Wait for one host handshake command; stop wins and unrelated commands are ignored."""
    read = wait or asyncio.wait_for
    while True:
        try:
            command = await read(commands.get(), timeout)
        except asyncio.TimeoutError as error:
            raise RuntimeError("Hermes 主机握手超时，未授权工具执行") from error
        if not isinstance(command, dict):
            continue
        if command.get("type") == "stop":
            return None
        if command.get("type") != expected:
            continue
        if expected == "native_admission_ack" and command.get("admissionId") != admission:
            raise RuntimeError("Hermes 主机回执不属于当前 admission")
        return command


async def inspect_native_state(client, request, state, binding, gateway_instance=None):
    sid, admission, actual, receipt = await read_existing_native_receipt(client, request, state, binding, gateway_instance)
    return format_native_proof(receipt, sid, admission, actual, gateway_instance)


async def stop_existing_native_state(client, request, state, binding, gateway_instance=None, max_polls=20, wait=None):
    sid, admission, actual, receipt = await read_existing_native_receipt(client, request, state, binding, gateway_instance)
    proof = format_native_proof(receipt, sid, admission, actual, gateway_instance)
    if receipt.get("status") == "terminal":
        if not isinstance(receipt.get("outcome"), str) or not receipt["outcome"]:
            return {**proof, "ok": False, "status": "unknown", "reason": "missing_native_outcome"}
        return proof
    queued_without_generation = receipt.get("status") == "queued" and receipt.get("execution_generation") is None
    if (receipt.get("status") not in ("queued", "started")
            or not isinstance(gateway_instance, str) or not gateway_instance
            or not PromptGenerations.valid_generation(receipt.get("authority_epoch"))
            or (not queued_without_generation and not PromptGenerations.valid_generation(receipt.get("execution_generation")))):
        return {**proof, "ok": False, "status": "unknown", "reason": "native_stop_authority_unconfirmed"}
    frozen = {**state, "authority_epoch": receipt["authority_epoch"]}
    if PromptGenerations.valid_generation(receipt.get("execution_generation")):
        frozen["execution_generation"] = receipt["execution_generation"]
    await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
    for attempt in range(min(20, max_polls)):
        current = validate_original_receipt(await client.rpc("prompt.receipt", session_id=sid, admission_id=admission), sid, admission, frozen)
        if current.get("status") == "terminal":
            terminal = format_native_proof(current, sid, admission, actual, gateway_instance, allow_generationless=queued_without_generation)
            if not isinstance(current.get("outcome"), str) or not current["outcome"]:
                return {**terminal, "ok": False, "status": "unknown", "reason": "missing_native_outcome"}
            return terminal
        if current.get("status") not in ("queued", "started"):
            break
        if attempt + 1 < min(20, max_polls):
            await (wait or asyncio.sleep)(0.25)
    return {**proof, "ok": False, "status": "unknown", "reason": "native_stop_unconfirmed"}


async def refresh_prompt_snapshot(client, sid, admission, pending, process_event, emit, workspace_path=None, binding=None, state=None):
    """Reconcile a replay gap using the same session, without submitting any input."""
    receipt = await client.rpc("prompt.receipt", session_id=sid, admission_id=admission)
    if (not isinstance(receipt, dict) or receipt.get("status") != "started"
            or not pending.valid_generation(receipt.get("execution_generation"))
            or receipt.get("admission_id") != admission
            or not isinstance(receipt.get("ref"), dict) or receipt["ref"].get("session_id") != sid):
        emit("status", text="原 Hermes 回合暂无可确认执行代次，待回应问题尚未恢复")
        return False
    generation = receipt["execution_generation"]
    if state is not None:
        validate_original_receipt(receipt, sid, admission, state)
    snapshot = await client.rpc("session.resume", session_id=sid)
    if not isinstance(snapshot, dict) or snapshot.get("session_id") != sid:
        raise RuntimeError("Hermes 快照会话不匹配，未恢复待回应问题")
    if binding is not None:
        validate_snapshot_workspace(snapshot, workspace_path, binding, sid)
    prompts = snapshot.get("prompts")
    if not isinstance(prompts, list) or any(
            not isinstance(prompt, dict)
            or prompt.get("kind") not in ("approval", "clarify")
            or not isinstance(prompt.get("prompt_id"), str) or not prompt["prompt_id"]
            or not pending.valid_generation(prompt.get("execution_generation"))
            or prompt["execution_generation"] != generation
            or prompt.get("admission_id", admission) != admission
            for prompt in prompts):
        emit("status", text="Hermes 快照缺少有效待回应列表，尚未恢复，继续核对")
        return False
    live = {prompt["prompt_id"] for prompt in prompts}
    for pid, prompt in list(pending.pending.items()):
        if pid not in live:
            process_event({"session_id": sid, "type": prompt["kind"] + ".settled",
                           "execution_generation": prompt["generation"], "payload": {"prompt_id": pid}})
    for prompt in prompts:
        process_event({"session_id": sid, "type": prompt["kind"] + ".request",
                       "execution_generation": prompt["execution_generation"], "payload": prompt})
    emit("status", text="已根据原 Hermes 会话快照核对待回应问题")
    return True


async def run(request):
    # Files are chosen by the Node host, never by model output.
    state_file = Path(request["state_file"])
    binding_file = Path(request["binding_file"])
    state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    binding = json.loads(binding_file.read_text(encoding="utf-8")) if binding_file.exists() else {}
    request["_recovery_read_only"] = isinstance(state, dict) and bool(state.get("admission_id"))
    validate_recovery_state(state)
    if not isinstance(binding, dict):
        raise RuntimeError("Hermes 会话绑定损坏")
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
        requested_stop = stop_queued()
        if requested_stop and not state.get("admission_id"):
            emit("result", ok=False, text="", outcome="interrupted", error="已停止，未创建回合")
            return
        sid, snapshot, actual_cwd = await open_native_session(client, request, state, binding)
        gateway_instance = getattr(discovery.endpoint, "instance_id", None)
        if state.get("gateway_instance_id") and state["gateway_instance_id"] != gateway_instance:
            raise RuntimeError("Hermes Gateway 实例已变化，保留旧证据，不提交新回合")
        state["session_id"] = sid
        if gateway_instance:
            state["gateway_instance_id"] = gateway_instance
        save(state_file, state)
        info = snapshot.get("info", {})
        identity = read_session_identity(HOME, sid, info.get("profile_name"))
        profile = info.get("profile_name") or identity["profile"]
        for key, expected in (("session_key", identity["sessionKey"]),
                              ("profile", identity["profile"])):
            if binding.get(key) and binding[key] != expected:
                raise RuntimeError("Hermes 稳定会话身份与既有绑定不一致")
        if identity["workspaceRoot"]:
            if os.path.normcase(canonical_workspace(identity["workspaceRoot"])) != os.path.normcase(actual_cwd):
                raise RuntimeError("Hermes 本地会话目录与 Gateway 快照不一致")
        if not binding:
            binding = {"session_id": sid, "session_key": identity["sessionKey"],
                       "profile": profile, "profile_home": str(HOME),
                       "model": info.get("model"), "cwd": actual_cwd}
            save(binding_file, binding)
        # Gateway passes the durable session id as task_id to the top-level agent turn.
        # The stable route key remains a separate identity field for the host-side check.
        task_id = sid
        emit("native_session", sessionId=sid, taskId=task_id,
             sessionKey=identity["sessionKey"], model=info.get("model"), cwd=actual_cwd,
             profile=profile, gateway=discovery.endpoint.api_origin)
        await asyncio.sleep(0)
        if request.get("requires_native_binding") is not True:
            requested_stop = stop_queued() or requested_stop
        if requested_stop and not state.get("admission_id"):
            emit("result", ok=False, text="", outcome="interrupted", sessionId=sid, error="已停止，未提交请求")
            return
        if request.get("requires_native_binding") is True:
            ready = await wait_for_handshake_command(commands, "native_session_ready")
            if ready is None:
                emit("result", ok=False, text="", outcome="interrupted", sessionId=sid,
                     error="已停止，未提交请求")
                return
        handshake_stop = False
        admission = await admit_original_prompt(client, request, state, snapshot, lambda value: save(state_file, value))
        if request.get("requires_native_binding") is True:
            receipt = await await_started_receipt(client, sid, admission, state)
            proof = format_native_proof(receipt, sid, admission, actual_cwd, gateway_instance)
            proof.update(taskId=task_id, sessionKey=identity["sessionKey"],
                         profile=profile, status="started", ok=True)
            emit("native_admission", **proof)
            acknowledgement = await wait_for_handshake_command(
                commands, "native_admission_ack", admission=admission,
            )
            if acknowledgement is None:
                await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
                handshake_stop = True
        emit("status", text="Hermes 已接收任务，正在处理")
        pending = PromptGenerations()
        replay = {"needed": True}
        stopping = handshake_stop
        cancel_at = time.monotonic() if handshake_stop else None
        if handshake_stop:
            emit("status", text="已向本回合发送停止请求，等待 Hermes 确认")
        if requested_stop:
            stopping = True
            cancel_at = time.monotonic()
            await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
            emit("status", text="已向原回合发送停止请求，等待 Hermes 确认")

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
                if pending.request(pid, kind.split(".")[0], generation):
                    emit("native_request", promptId=pid, kind=kind.split(".")[0], executionGeneration=generation, admissionId=admission,
                         text=(str(payload.get("question") or payload.get("description") or payload.get("text") or "Hermes 需要你的回应")
                               + ("\n" + str(payload["command"]) if payload.get("command") else ""))[:5000],
                         choices=payload.get("choices") or [])
            elif kind in ("approval.settled", "clarify.settled"):
                pid = payload.get("prompt_id")
                if pending.settle(pid, generation):
                    emit("native_settled", promptId=pid, executionGeneration=generation, admissionId=admission)
            elif kind == "session.replay_gap":
                replay["needed"] = True
                emit("native_gap", admissionId=admission, executionGeneration=generation)
                emit("status", text="Hermes 事件存在缺口，正在查询原会话快照")

        while True:
            while not client.events.empty():
                frame = client.events.get_nowait()
                if isinstance(frame, Exception):
                    raise frame
                process_event(frame.get("params", {}))
            if replay["needed"]:
                replay["needed"] = not await refresh_prompt_snapshot(client, sid, admission, pending, process_event, emit, workspace_path=request.get("workspace_path"), binding=binding, state=state)
                if not replay["needed"]:
                    emit("native_gap_reconciled", admissionId=admission, executionGeneration=(state or {}).get("execution_generation"))
            while not commands.empty():
                command = commands.get_nowait()
                if command.get("type") == "stop" and not stopping:
                    stopping = True
                    cancel_at = time.monotonic()
                    await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
                    emit("status", text="已向本回合发送停止请求，等待 Hermes 确认")
                elif command.get("type") == "respond" and not stopping:
                    pid = command.get("prompt_id")
                    prompt = pending.response(command)
                    if not prompt:
                        emit("response_ack", requestId=command.get("request_id"), ok=False, error="问题已失效，请刷新状态")
                        continue
                    try:
                        answer = str(command.get("answer", ""))
                        await client.rpc(prompt["kind"] + ".respond", session_id=sid,
                                         execution_generation=command["execution_generation"], prompt_id=pid,
                                         **({"choice": answer} if prompt["kind"] == "approval" else {"answer": answer}))
                        emit("response_ack", requestId=command.get("request_id"), ok=True)
                    except Exception:
                        emit("response_ack", requestId=command.get("request_id"), ok=False, error="Hermes 未接受回应，请核查该会话")
            receipt = await client.rpc("prompt.receipt", session_id=sid, admission_id=admission, include_result=True)
            validate_original_receipt(receipt, sid, admission, state)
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


async def inspect(request):
    state_file, binding_file = Path(request["state_file"]), Path(request["binding_file"])
    if not state_file.is_file():
        raise RuntimeError("原生回执不存在，无法核查")
    state = json.loads(state_file.read_text(encoding="utf-8"))
    binding = json.loads(binding_file.read_text(encoding="utf-8")) if binding_file.exists() else {}
    validate_recovery_state(state)
    discovery = discover_gateway_endpoint(HOME, timeout=5)
    if discovery.state != "ready" or discovery.endpoint is None:
        raise RuntimeError("Hermes Gateway 未就绪，无法核查原回合")
    async with connect_gateway(endpoint=discovery.endpoint) as client:
        return await inspect_native_state(client, request, state, binding, getattr(discovery.endpoint, "instance_id", None))


async def stop_existing(request):
    state_file, binding_file = Path(request["state_file"]), Path(request["binding_file"])
    if not state_file.is_file():
        raise RuntimeError("原生回执不存在，无法停止原回合")
    state = json.loads(state_file.read_text(encoding="utf-8"))
    binding = json.loads(binding_file.read_text(encoding="utf-8")) if binding_file.exists() else {}
    validate_recovery_state(state)
    discovery = discover_gateway_endpoint(HOME, timeout=5)
    if discovery.state != "ready" or discovery.endpoint is None:
        raise RuntimeError("Hermes Gateway 未就绪，无法停止原回合")
    async with connect_gateway(endpoint=discovery.endpoint) as client:
        return await stop_existing_native_state(client, request, state, binding, getattr(discovery.endpoint, "instance_id", None))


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
        if request.get("mode") == "inspect":
            emit("inspection", **asyncio.run(inspect(request)))
        elif request.get("mode") == "stop_existing":
            emit("inspection", **asyncio.run(stop_existing(request)))
        elif request.get("cleanup_only") is True:
            asyncio.run(cleanup(request))
            emit("cleanup_requested")
        else:
            asyncio.run(run(request))
    except Exception as error:
        uncertain = bool(request and request.get("_recovery_read_only"))
        if request and request.get("mode") not in ("inspect", "stop_existing") and not uncertain:
            try:
                asyncio.run(cleanup(request))
            except Exception:
                uncertain = True
        if request and request.get("mode") in ("inspect", "stop_existing"):
            emit("inspection", ok=False, status="unknown", error=str(error)[:1500])
        else:
            emit("bridge_error", error=str(error)[:1500], stopUnconfirmed=uncertain)
        sys.exit(1)
