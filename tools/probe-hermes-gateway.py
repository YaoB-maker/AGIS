"""Explicit native Hermes smoke probe. No configuration/model/tool overrides."""
import asyncio
import json
import os
from pathlib import Path
import sys
import uuid

HOME = Path(os.environ["LOCALAPPDATA"]) / "hermes"
sys.path.insert(0, str(HOME / "hermes-agent"))
os.environ["HERMES_HOME"] = str(HOME)
os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
import hermes_bootstrap  # Activate the existing installed dependency environment.
from hermes_cli.gateway_runtime import discover_gateway_endpoint
from hermes_cli.gateway_client import connect_gateway

EVIDENCE = Path(__file__).resolve().parents[1] / ".agis" / "hermes-native-probe.json"


async def main():
    evidence_file = EVIDENCE.with_name("hermes-native-cancel-probe.json") if "--cancel" in sys.argv else EVIDENCE
    if "--cancel" in sys.argv and evidence_file.exists():
        prior_cancel = json.loads(evidence_file.read_text(encoding="utf-8"))
        if prior_cancel.get("cancel_verdict"):
            raise RuntimeError("Cancellation probe is already recorded; do not submit it again")
    discovery = discover_gateway_endpoint(HOME, timeout=5)
    if discovery.state != "ready" or discovery.endpoint is None:
        raise RuntimeError("Existing Hermes gateway is not ready; no startup attempted")
    async with connect_gateway(endpoint=discovery.endpoint) as client:
        previous = json.loads(EVIDENCE.read_text(encoding="utf-8")) if EVIDENCE.exists() else {}
        if previous.get("session_id"):
            created = await client.rpc("session.resume", session_id=previous["session_id"])
        else:
            created = await client.rpc(
                "session.create", source="gui", title="AGIS · 原生接入验证",
                follow_profile_config=True,
            )
        ref = created.get("ref", {})
        sid = created.get("session_id") or ref.get("session_id")
        evidence = {**previous,
            "gateway": discovery.endpoint.api_origin,
            "gateway_instance": discovery.endpoint.instance_id,
            "profile_home": str(HOME),
            "created_keys": list(created),
            "session_id": sid,
            "info": {k: created.get("info", {}).get(k) for k in
                     ("profile_name", "profile_id", "model", "provider", "enabled_toolsets", "tool_count", "yolo", "cwd")},
            "model_overridden": False,
            "tools_overridden": False,
            "prompt_submitted": bool(previous.get("admission_id")),
        }
        EVIDENCE.parent.mkdir(parents=True, exist_ok=True)
        evidence_file.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(evidence, ensure_ascii=False), flush=True)
        if "--inspect" in sys.argv:
            replay = await client.rpc("session.events.since", session_id=sid, last_sequence=0)
            counts = {}
            tools = []
            for event in replay.get("events", []):
                kind = event.get("type", "unknown")
                counts[kind] = counts.get(kind, 0) + 1
                if kind.startswith("tool."):
                    payload = event.get("payload", {})
                    tools.append({"type": kind, "name": payload.get("name") or payload.get("tool_name")})
            evidence["replay_event_counts"] = counts
            evidence["replay_tools"] = tools
            evidence["replay_response_keys"] = list(replay)
            if previous.get("admission_id"):
                receipt = await client.rpc("prompt.receipt", session_id=sid,
                                           admission_id=previous["admission_id"], include_result=True)
                messages = (receipt.get("result") or {}).get("messages", [])
                calls = []
                for message in messages:
                    for call in message.get("tool_calls", []) or []:
                        calls.append((call.get("function") or {}).get("name"))
                evidence["confirmed_tool_calls"] = calls
            evidence_file.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
            print(json.dumps({k: evidence.get(k) for k in ("replay_response_keys", "confirmed_tool_calls", "marker_returned")}, ensure_ascii=False), flush=True)
            return
        if "--turn" not in sys.argv and "--cancel" not in sys.argv:
            return
        if "--turn" in sys.argv and previous.get("admission_id"):
            raise RuntimeError("A probe turn is already recorded; inspect it instead of resending")
        fixture = EVIDENCE.parent / "hermes-native-中文" / "说明.txt"
        fixture.parent.mkdir(parents=True, exist_ok=True)
        fixture.write_text("AGIS_NATIVE_PATH_OK_20261111\n只读中文路径验证。\n", encoding="utf-8")
        request = ("这是AGIS原生接入测试。请只读以下UTF-8文件的前两行：" + str(fixture)
                   + "。不要写文件、安装、调用网络或保存记忆。最后返回第一行标记和读取是否成功。")
        if "--cancel" in sys.argv:
            request = "这是独立会话停止测试。请仅回复收到，不调用工具、不修改文件。"
        receipt = await client.rpc("prompt.submit", session_id=sid, input_id=uuid.uuid4().hex, text=request)
        admission = receipt.get("admission_id")
        evidence["prompt_submitted"] = True
        evidence["admission_id"] = admission
        evidence["receipt_status"] = receipt.get("status")
        evidence_file.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"submitted": True, "admission_id": admission, "status": receipt.get("status")}), flush=True)
        if not admission:
            raise RuntimeError("No durable admission receipt; do not resend")
        if "--cancel" in sys.argv:
            for _ in range(40):
                status = await client.rpc("prompt.receipt", session_id=sid, admission_id=admission)
                if status.get("status") != "queued":
                    break
                await asyncio.sleep(0.25)
            evidence["status_before_cancel"] = status.get("status")
            cancelled = await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
            evidence["cancel_verdict"] = {k: cancelled.get(k) for k in ("status", "outcome", "session_id", "admission_id")}
        methods = {}
        outcome = None
        for _ in range(45):
            while not client.events.empty():
                frame = client.events.get_nowait()
                if isinstance(frame, Exception):
                    raise frame
                name = frame.get("method", "unknown")
                methods[name] = methods.get(name, 0) + 1
            outcome = await client.rpc("prompt.receipt", session_id=sid, admission_id=admission, include_result=True)
            if outcome.get("status") == "terminal":
                break
            await asyncio.sleep(2)
        if outcome.get("status") != "terminal":
            # A timed-out observer must not leave its own turn running or cancel other work.
            await client.rpc("prompt.cancel", session_id=sid, admission_id=admission)
            evidence["observer_timeout"] = True
        evidence["event_counts"] = methods
        evidence["turn_status"] = outcome.get("status")
        evidence["turn_outcome"] = outcome.get("outcome")
        after = discover_gateway_endpoint(HOME, timeout=5)
        evidence["gateway_ready_after"] = after.state == "ready"
        evidence["same_gateway_after"] = bool(after.endpoint and after.endpoint.instance_id == discovery.endpoint.instance_id)
        result = outcome.get("result")
        # Only test-owned marker presence is recorded; no internal reasoning or other chats.
        if "--cancel" not in sys.argv:
            evidence["marker_returned"] = "AGIS_NATIVE_PATH_OK_20261111" in json.dumps(result, ensure_ascii=False)
        rows = await client.rpc("session.list", title="AGIS · 原生接入验证")
        evidence["listed"] = any(row.get("id") in {sid, created.get("stored_session_id")} for row in rows.get("sessions", []))
        evidence["result_keys"] = list(result) if isinstance(result, dict) else type(result).__name__
        evidence_file.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(evidence, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
