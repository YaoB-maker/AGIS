"""Offline recovery protocol tests; no Hermes imports, sessions, or model calls."""
import ast
import asyncio
import os
import json
import io
import sqlite3
import time
from types import SimpleNamespace
from pathlib import Path
import tempfile
import unittest


class NativeRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.other = self.root / "other"
        self.other.mkdir()
        database = self.root / "state.db"
        connection = sqlite3.connect(database)
        connection.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, session_key TEXT, cwd TEXT, profile_name TEXT)")
        connection.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)",
                           ("original", "gui:original", str(self.root), "default"))
        connection.commit()
        connection.close()
        tree = ast.parse((Path(__file__).resolve().parents[1] / "tools/hermes-gateway.py").read_text(encoding="utf-8"))
        self.tree = tree
        names = {"PromptGenerations", "canonical_workspace", "validate_snapshot_workspace", "validate_recovery_state",
                 "open_native_session", "admit_original_prompt", "inspect_native_state", "validate_original_receipt",
                 "refresh_prompt_snapshot", "run", "inspect", "read_existing_native_receipt", "format_native_proof",
                 "stop_existing_native_state", "stop_existing", "read_session_identity",
                 "await_started_receipt", "wait_for_handshake_command"}
        nodes = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names]
        self.scope = {"Path": Path, "os": os, "sqlite3": sqlite3, "asyncio": asyncio}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "native-recovery", "exec"), self.scope)
        for name in names:
            self.assertTrue(name in self.scope, "missing recovery branch: " + name)
        self.snapshot = {"session_id": "original", "info": {"cwd": str(self.root)}, "prompts": [], "authority_epoch": 7}
        self.request = {"workspace_path": str(self.root), "input_id": "stable-input", "message": "fixture"}
        self.binding = {"session_id": "original", "cwd": str(self.root)}

    def client(self, snapshot=None, receipt=None):
        snapshot = self.snapshot if snapshot is None else snapshot
        receipt = receipt or {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "terminal", "outcome": "completed", "authority_epoch": 7, "execution_generation": 3}
        calls = []
        class Client:
            async def rpc(self, method, **values):
                calls.append((method, values))
                return receipt if method in ("prompt.receipt", "prompt.submit") else snapshot
        return Client(), calls

    def test_resume_validates_cwd_and_never_writes_or_submits(self):
        client, calls = self.client()
        result = asyncio.run(self.scope["open_native_session"](client, self.request, {"session_id": "original", "admission_id": "admitted"}, self.binding))
        self.assertEqual(result[0], "original")
        self.assertEqual(calls, [("session.resume", {"session_id": "original"})])
        for snapshot in ({"session_id": "original", "info": {}}, {**self.snapshot, "info": {"cwd": str(self.other)}}, {**self.snapshot, "session_id": "other"}):
            with self.subTest(snapshot=snapshot), self.assertRaises(RuntimeError):
                client, calls = self.client(snapshot)
                asyncio.run(self.scope["open_native_session"](client, self.request, {"session_id": "original"}, self.binding))

    def test_attempted_without_admission_and_admission_without_session_never_call_gateway(self):
        for state in ({"submission_attempted": True, "session_id": "original"}, {"admission_id": "admitted"}):
            client, calls = self.client()
            with self.subTest(state=state), self.assertRaises(RuntimeError):
                asyncio.run(self.scope["open_native_session"](client, self.request, state, self.binding))
            self.assertEqual(calls, [])

    def test_session_identity_comes_from_the_read_only_hermes_state_row(self):
        connection = sqlite3.connect(self.root / "state.db")
        connection.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)",
                           ("identity", "gui:stable-route", str(self.root), "default"))
        connection.commit()
        connection.close()
        identity = self.scope["read_session_identity"](self.root, "identity", "default")
        self.assertEqual(identity, {"sessionKey": "gui:stable-route",
                                    "workspaceRoot": str(self.root), "profile": "default"})
        with self.assertRaises(RuntimeError):
            self.scope["read_session_identity"](self.root, "identity", "other")
        with self.assertRaises(RuntimeError):
            self.scope["read_session_identity"](self.root, "missing")

    def test_started_receipt_requires_explicit_authority_and_waits_while_queued(self):
        sid, admission = "original", "admitted"
        queued = {"admission_id": admission, "ref": {"session_id": sid}, "status": "queued"}
        started = {**queued, "status": "started", "authority_epoch": 7, "execution_generation": 3}
        class Client:
            def __init__(self):
                self.receipts = [queued, started]
            async def rpc(self, method, **values):
                self.assertion = (method, values)
                return self.receipts.pop(0)
        client, waits = Client(), []
        async def wait(seconds):
            waits.append(seconds)
        self.assertEqual(asyncio.run(self.scope["await_started_receipt"](
            client, sid, admission, {}, max_polls=3, wait=wait)), started)
        self.assertEqual(waits, [0.25])
        for receipt in ({**started, "authority_epoch": None},
                        {**started, "execution_generation": None},
                        {**queued, "status": "terminal", "outcome": "completed"}):
            class BadClient:
                async def rpc(self, method, **values):
                    return receipt
            with self.assertRaises(RuntimeError):
                asyncio.run(self.scope["await_started_receipt"](
                    BadClient(), sid, admission, {}, max_polls=1))

    def test_handshake_waits_for_exact_ack_and_stop_wins(self):
        async def read(awaitable, timeout):
            self.assertEqual(timeout, 10)
            return await awaitable
        async def scenario(first):
            queue = asyncio.Queue()
            for command in first:
                queue.put_nowait(command)
            return await self.scope["wait_for_handshake_command"](
                queue, "native_admission_ack", admission="admitted", wait=read)
        self.assertEqual(asyncio.run(scenario([
            {"type": "native_session_ready"},
            {"type": "native_admission_ack", "admissionId": "admitted"},
        ]))["admissionId"], "admitted")
        self.assertIsNone(asyncio.run(scenario([{"type": "stop"}])))
        with self.assertRaises(RuntimeError):
            asyncio.run(scenario([
                {"type": "native_admission_ack", "admissionId": "other"},
            ]))

    def test_real_run_submits_only_after_session_ready_and_emits_full_admission_before_ack(self):
        state_file, binding_file = self.root / "handshake-state.json", self.root / "handshake-binding.json"
        snapshot = {"session_id": "original", "info": {
            "cwd": str(self.root), "model": "fixture", "profile_name": "default",
        }, "pending": [], "prompts": []}
        started = {"admission_id": "handshake-admission", "ref": {"session_id": "original"},
                   "status": "started", "authority_epoch": 7, "execution_generation": 3}
        terminal = {**started, "status": "terminal", "outcome": "completed",
                    "result": {"final_response": "fixture done"}}
        calls = []
        class Client:
            def __init__(self):
                self.events = asyncio.Queue()
                self.receipts = 0
            async def rpc(self, method, **values):
                calls.append((method, values))
                if method in ("session.create", "session.resume"):
                    return snapshot
                if method == "prompt.submit":
                    return started
                if method == "prompt.receipt":
                    self.receipts += 1
                    return started if self.receipts == 1 else terminal
                raise AssertionError(method)
        client = Client()
        commands, events = asyncio.Queue(), []
        class Connector:
            async def __aenter__(self):
                return client
            async def __aexit__(self, *args):
                return False
        async def refresh(*args, **kwargs):
            return True
        def emit(event_type, **values):
            event = {"type": event_type, **values}
            events.append(event)
            if event_type == "native_session":
                self.assertEqual(event["taskId"], "original")
                self.assertEqual(event["sessionKey"], "gui:original")
                commands.put_nowait({"type": "native_session_ready"})
            elif event_type == "native_admission":
                self.assertEqual(event["sessionKey"], "gui:original")
                self.assertEqual(event["taskId"], "original")
                commands.put_nowait({"type": "native_admission_ack",
                                     "admissionId": event["admissionId"]})
        endpoint = SimpleNamespace(instance_id="host", api_origin="http://127.0.0.1")
        runtime = SimpleNamespace(
            Queue=lambda: commands, sleep=asyncio.sleep,
            get_running_loop=asyncio.get_running_loop,
            wait_for=asyncio.wait_for, TimeoutError=asyncio.TimeoutError,
        )
        self.scope.update(asyncio=runtime, json=json, sys=SimpleNamespace(stdin=io.StringIO()), time=time,
                          threading=SimpleNamespace(Thread=lambda **kwargs: SimpleNamespace(start=lambda: None)),
                          HOME=self.root, discover_gateway_endpoint=lambda *args, **kwargs: SimpleNamespace(state="ready", endpoint=endpoint),
                          connect_gateway=lambda **kwargs: Connector(), refresh_prompt_snapshot=refresh,
                          emit=emit, save=lambda file, data: file.write_text(json.dumps(data), encoding="utf-8"))
        request = {**self.request, "state_file": str(state_file), "binding_file": str(binding_file),
                   "requires_native_binding": True}
        asyncio.run(self.scope["run"](request))
        self.assertEqual([method for method, _ in calls],
                         ["session.create", "prompt.submit", "prompt.receipt", "prompt.receipt"])
        types = [event["type"] for event in events]
        self.assertLess(types.index("native_session"), types.index("native_admission"))
        self.assertLess(types.index("native_admission"), types.index("status"))
        admission = next(event for event in events if event["type"] == "native_admission")
        self.assertEqual(admission["admissionId"], "handshake-admission")
        self.assertEqual(admission["gatewayInstanceId"], "host")
        self.assertEqual(admission["gatewayEpoch"], 7)
        self.assertEqual(admission["executionGeneration"], 3)
        self.assertEqual(admission["workspaceRoot"], str(self.root.resolve()))
        saved_binding = json.loads(binding_file.read_text(encoding="utf-8"))
        self.assertEqual(saved_binding["session_key"], "gui:original")
        self.assertEqual(saved_binding["profile"], "default")

    def test_submission_crash_windows_do_not_replay_an_uncertain_attempt(self):
        client, calls = self.client()
        state = {"session_id": "original"}
        durable = []
        def save(value):
            durable.append(dict(value))
            if value.get("admission_id"):
                raise OSError("crash before admission persisted")
        with self.assertRaises(OSError):
            asyncio.run(self.scope["admit_original_prompt"](client, self.request, state, self.snapshot, save))
        self.assertTrue(durable[0]["submission_attempted"])
        self.assertNotIn("admission_id", durable[0])
        client, calls = self.client()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["admit_original_prompt"](client, self.request, durable[0], self.snapshot, save))
        self.assertEqual(calls, [])

    def test_crashes_before_attempt_save_and_after_attempt_before_rpc_are_distinguished(self):
        client, calls = self.client()
        def failed_save(value):
            raise OSError("crash before durable attempt marker")
        with self.assertRaises(OSError):
            asyncio.run(self.scope["admit_original_prompt"](client, self.request, {"session_id": "original"}, self.snapshot, failed_save))
        self.assertEqual(calls, [])
        durable = []
        self.assertEqual(asyncio.run(self.scope["admit_original_prompt"](client, self.request, {"session_id": "original"}, self.snapshot, lambda value: durable.append(dict(value)))), "admitted")
        self.assertEqual([method for method, _ in calls], ["prompt.submit"])
        class LostRpc:
            async def rpc(self, method, **values):
                raise ConnectionError("crash before submit reply")
        durable.clear()
        with self.assertRaises(ConnectionError):
            asyncio.run(self.scope["admit_original_prompt"](LostRpc(), self.request, {"session_id": "original"}, self.snapshot, lambda value: durable.append(dict(value))))
        client, calls = self.client()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["admit_original_prompt"](client, self.request, durable[0], self.snapshot, lambda value: None))
        self.assertEqual(calls, [])
        saved = {"session_id": "original", "admission_id": "admitted", "submission_attempted": True}
        self.assertEqual(asyncio.run(self.scope["admit_original_prompt"](client, self.request, saved, self.snapshot, lambda value: None)), "admitted")
        self.assertEqual(calls, [])

    def test_inspection_is_read_only_original_receipt_and_workspace_proof(self):
        client, calls = self.client()
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7}
        result = asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "host"))
        self.assertEqual(result["status"], "terminal")
        self.assertTrue(result["ok"])
        self.assertEqual(result["workspaceRoot"], str(self.root.resolve()))
        self.assertEqual(result["executionGeneration"], 3)
        self.assertEqual([item[0] for item in calls], ["session.resume", "prompt.receipt"])
        self.assertEqual(calls[1][1]["admission_id"], "admitted")
        self.assertEqual(state["authority_epoch"], 7)
        self.assertEqual(self.binding["cwd"], str(self.root))

    def test_binding_and_receipt_drift_cannot_be_inspected_as_verified(self):
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7}
        client, calls = self.client()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["inspect_native_state"](client, self.request, state, {**self.binding, "cwd": str(self.other)}, "host"))
        for receipt in ({"admission_id": "other", "ref": {"session_id": "original"}},
                        {"admission_id": "admitted", "ref": {"session_id": "other"}}):
            client, calls = self.client(receipt=receipt)
            with self.assertRaises(RuntimeError):
                asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "host"))

    def test_inspection_requires_authority_and_original_receipt_generation(self):
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7}
        client, calls = self.client()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "other-host"))
        self.assertEqual(calls, [])
        receipt = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "terminal", "outcome": "completed", "authority_epoch": 7}
        client, calls = self.client(receipt=receipt)
        result = asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "host"))
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "unknown")
        self.assertNotIn("executionGeneration", result)
        client, calls = self.client(receipt={**receipt, "authority_epoch": 8, "execution_generation": 3})
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "host"))

    def test_inspection_rejects_receipt_generation_different_from_frozen_original(self):
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7, "execution_generation": 3}
        receipt = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "terminal", "outcome": "completed", "authority_epoch": 7, "execution_generation": 4}
        client, calls = self.client(receipt=receipt)
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["inspect_native_state"](client, self.request, state, self.binding, "host"))

    def test_real_run_initial_snapshot_cannot_import_next_admission_and_binding_is_unchanged(self):
        state_file, binding_file = self.root / "state.json", self.root / "binding.json"
        state_file.write_text(json.dumps({"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host"}), encoding="utf-8")
        binding_file.write_text(json.dumps(self.binding), encoding="utf-8")
        before = binding_file.read_bytes()
        snapshot = {**self.snapshot, "prompts": [{"kind": "approval", "prompt_id": "next-turn", "execution_generation": 4}], "running": True}
        client, calls = self.client(snapshot)
        client.events = asyncio.Queue()
        class Connector:
            async def __aenter__(self):
                return client
            async def __aexit__(self, *args):
                return False
        events = []
        endpoint = SimpleNamespace(instance_id="host", api_origin="fixture")
        self.scope.update(asyncio=asyncio, json=json, sys=SimpleNamespace(stdin=io.StringIO()), time=time,
                          threading=SimpleNamespace(Thread=lambda **kwargs: SimpleNamespace(start=lambda: None)),
                          HOME=self.root, discover_gateway_endpoint=lambda *args, **kwargs: SimpleNamespace(state="ready", endpoint=endpoint),
                          connect_gateway=lambda **kwargs: Connector(),
                          emit=lambda event_type, **values: events.append({"type": event_type, **values}),
                          save=lambda file, data: file.write_text(json.dumps(data), encoding="utf-8"))
        request = {**self.request, "state_file": str(state_file), "binding_file": str(binding_file)}
        asyncio.run(self.scope["run"](request))
        self.assertEqual(binding_file.read_bytes(), before)
        self.assertFalse(any(event["type"] == "native_request" for event in events))
        self.assertEqual(events[-1]["type"], "result")
        self.assertEqual(events[-1]["admissionId"], "admitted")
        self.assertEqual([method for method, _ in calls], ["session.resume", "prompt.receipt", "prompt.receipt"])
        before_state = state_file.read_bytes()
        calls.clear()
        result = asyncio.run(self.scope["inspect"](request))
        self.assertTrue(result["ok"])
        self.assertEqual(state_file.read_bytes(), before_state)
        self.assertEqual(binding_file.read_bytes(), before)
        self.assertEqual([method for method, _ in calls], ["session.resume", "prompt.receipt"])
        snapshot["info"] = {"cwd": str(self.other)}
        calls.clear()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["run"](request))
        self.assertEqual(state_file.read_bytes(), before_state)
        self.assertEqual(binding_file.read_bytes(), before)
        self.assertEqual([method for method, _ in calls], ["session.resume"])
        snapshot["info"] = {"cwd": str(self.root)}
        frozen = json.loads(state_file.read_text(encoding="utf-8"))
        frozen["execution_generation"] = 3
        state_file.write_text(json.dumps(frozen), encoding="utf-8")
        original_rpc = client.rpc
        async def changed_generation(method, **values):
            if method == "prompt.receipt":
                return {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "started", "authority_epoch": 7, "execution_generation": 4}
            return await original_rpc(method, **values)
        client.rpc = changed_generation
        events.clear()
        with self.assertRaises(RuntimeError):
            asyncio.run(self.scope["run"](request))
        self.assertFalse(any(event["type"] in ("native_request", "result") for event in events))

    def test_stop_before_recovery_cancels_only_original_admission_and_verifies_receipt(self):
        state_file, binding_file = self.root / "state.json", self.root / "binding.json"
        state_file.write_text(json.dumps({"session_id": "original", "admission_id": "admitted"}), encoding="utf-8")
        binding_file.write_text(json.dumps(self.binding), encoding="utf-8")
        client, calls = self.client()
        client.events = asyncio.Queue()
        class Connector:
            async def __aenter__(self):
                return client
            async def __aexit__(self, *args):
                return False
        def commands():
            queue = asyncio.Queue()
            queue.put_nowait({"type": "stop"})
            return queue
        events = []
        endpoint = SimpleNamespace(instance_id="host", api_origin="fixture")
        self.scope.update(asyncio=SimpleNamespace(Queue=commands, sleep=asyncio.sleep, get_running_loop=asyncio.get_running_loop),
                          json=json, sys=SimpleNamespace(stdin=io.StringIO()), time=time,
                          threading=SimpleNamespace(Thread=lambda **kwargs: SimpleNamespace(start=lambda: None)),
                          HOME=self.root, discover_gateway_endpoint=lambda *args, **kwargs: SimpleNamespace(state="ready", endpoint=endpoint),
                          connect_gateway=lambda **kwargs: Connector(),
                          emit=lambda event_type, **values: events.append({"type": event_type, **values}),
                          save=lambda file, data: file.write_text(json.dumps(data), encoding="utf-8"))
        asyncio.run(self.scope["run"]({**self.request, "state_file": str(state_file), "binding_file": str(binding_file)}))
        methods = [method for method, _ in calls]
        self.assertIn("prompt.cancel", methods)
        self.assertIn("prompt.receipt", methods)
        self.assertNotIn("prompt.submit", methods)
        self.assertNotIn("session.create", methods)
        self.assertEqual(next(values for method, values in calls if method == "prompt.cancel")["admission_id"], "admitted")
        self.assertEqual(events[-1]["admissionId"], "admitted")

    def test_main_error_recovery_does_not_automatically_cancel_existing_admission(self):
        entry = next(node for node in self.tree.body if isinstance(node, ast.If)
                     and isinstance(node.test, ast.Compare) and isinstance(node.test.left, ast.Name)
                     and node.test.left.id == "__name__")
        for mode in ("recover-existing", "inspect", "stop_existing"):
            calls, events = [], []
            async def failed(request):
                request["_recovery_read_only"] = True
                raise RuntimeError("cwd drift")
            async def cleanup(request):
                calls.append("cancel-cleanup")
            def quit_process(code):
                raise SystemExit(code)
            scope = {"__name__": "__main__", "json": json, "asyncio": asyncio, "run": failed, "inspect": failed, "stop_existing": failed,
                     "cleanup": cleanup, "sys": SimpleNamespace(stdin=io.StringIO(json.dumps({"mode": mode}) + "\n"), exit=quit_process),
                     "emit": lambda event_type, **values: events.append({"type": event_type, **values})}
            with self.subTest(mode=mode), self.assertRaises(SystemExit):
                exec(compile(ast.Module(body=[entry], type_ignores=[]), "native-main-recovery", "exec"), scope)
            self.assertEqual(calls, [])
            if mode in ("inspect", "stop_existing"):
                self.assertEqual(events[-1]["status"], "unknown")
            else:
                self.assertTrue(events[-1]["stopUnconfirmed"])

    def stop_client(self, initial, terminal=None, snapshot=None):
        calls = []
        snapshot = self.snapshot if snapshot is None else snapshot
        receipts = [initial] + ([terminal] if terminal is not None else [])
        class Client:
            async def rpc(self, method, **values):
                calls.append((method, values))
                if method == "prompt.receipt":
                    return receipts.pop(0) if len(receipts) > 1 else receipts[0]
                return snapshot
        return Client(), calls

    def test_stop_existing_cancels_only_original_admission_then_requires_terminal_receipt(self):
        initial = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "started", "authority_epoch": 7, "execution_generation": 3}
        client, calls = self.stop_client(initial, {**initial, "status": "terminal", "outcome": "interrupted"})
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7, "execution_generation": 3}
        self.scope["asyncio"] = asyncio
        proof = asyncio.run(self.scope["stop_existing_native_state"](client, self.request, state, self.binding, "host"))
        self.assertTrue(proof["ok"])
        self.assertEqual(proof["status"], "terminal")
        self.assertEqual([method for method, _ in calls], ["session.resume", "prompt.receipt", "prompt.cancel", "prompt.receipt"])
        self.assertTrue(all(values.get("admission_id") == "admitted" for method, values in calls if method.startswith("prompt.")))

    def test_stop_existing_drift_never_sends_cancel_and_unconfirmed_exit_remains_unknown(self):
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7, "execution_generation": 3}
        receipt = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "started", "authority_epoch": 7, "execution_generation": 4}
        self.scope["asyncio"] = asyncio
        for changed in (receipt, {**receipt, "execution_generation": 3, "authority_epoch": 8}):
            client, calls = self.stop_client(changed)
            with self.assertRaises(RuntimeError):
                asyncio.run(self.scope["stop_existing_native_state"](client, self.request, state, self.binding, "host"))
            self.assertNotIn("prompt.cancel", [method for method, _ in calls])
        receipt["execution_generation"] = 3
        client, calls = self.stop_client(receipt)
        async def no_wait(seconds):
            pass
        proof = asyncio.run(self.scope["stop_existing_native_state"](client, self.request, state, self.binding, "host", max_polls=2, wait=no_wait))
        self.assertFalse(proof["ok"])
        self.assertEqual(proof["status"], "unknown")
        self.assertEqual([method for method, _ in calls].count("prompt.cancel"), 1)
        self.assertEqual([method for method, _ in calls].count("prompt.receipt"), 3)

    def test_queued_original_admission_can_be_cancelled_without_guessing_a_generation(self):
        queued = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "queued", "authority_epoch": 7, "execution_generation": None}
        client, calls = self.stop_client(queued, {**queued, "status": "terminal", "outcome": "interrupted"})
        self.scope["asyncio"] = asyncio
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7}
        proof = asyncio.run(self.scope["stop_existing_native_state"](client, self.request, state, self.binding, "host"))
        self.assertTrue(proof["ok"])
        self.assertEqual(proof["status"], "terminal")
        self.assertNotIn("executionGeneration", proof)
        self.assertEqual([method for method, _ in calls].count("prompt.cancel"), 1)

    def test_real_stop_existing_mode_is_read_only_and_drift_never_triggers_general_cleanup(self):
        state = {"session_id": "original", "admission_id": "admitted", "gateway_instance_id": "host", "authority_epoch": 7, "execution_generation": 3}
        state_file, binding_file = self.root / "state.json", self.root / "binding.json"
        state_file.write_text(json.dumps(state), encoding="utf-8")
        binding_file.write_text(json.dumps(self.binding), encoding="utf-8")
        before = state_file.read_bytes(), binding_file.read_bytes()
        initial = {"admission_id": "admitted", "ref": {"session_id": "original"}, "status": "started", "authority_epoch": 7, "execution_generation": 3}
        client, calls = self.stop_client(initial, {**initial, "status": "terminal", "outcome": "interrupted"})
        class Connector:
            async def __aenter__(self):
                return client
            async def __aexit__(self, *args):
                return False
        events, cleanup_calls = [], []
        async def cleanup(request):
            cleanup_calls.append(request)
        def quit_process(code):
            raise SystemExit(code)
        request = {**self.request, "mode": "stop_existing", "state_file": str(state_file), "binding_file": str(binding_file)}
        endpoint = SimpleNamespace(instance_id="host", api_origin="fixture")
        self.scope.update(__name__="__main__", json=json, asyncio=asyncio, HOME=self.root, cleanup=cleanup,
                          sys=SimpleNamespace(stdin=io.StringIO(json.dumps(request) + "\n"), exit=quit_process),
                          discover_gateway_endpoint=lambda *args, **kwargs: SimpleNamespace(state="ready", endpoint=endpoint),
                          connect_gateway=lambda **kwargs: Connector(), emit=lambda event_type, **values: events.append({"type": event_type, **values}))
        entry = next(node for node in self.tree.body if isinstance(node, ast.If) and isinstance(node.test, ast.Compare)
                     and isinstance(node.test.left, ast.Name) and node.test.left.id == "__name__")
        exec(compile(ast.Module(body=[entry], type_ignores=[]), "native-stop-existing-main", "exec"), self.scope)
        self.assertTrue(events[-1]["ok"])
        self.assertEqual(events[-1]["type"], "inspection")
        self.assertEqual([method for method, _ in calls], ["session.resume", "prompt.receipt", "prompt.cancel", "prompt.receipt"])
        self.assertEqual((state_file.read_bytes(), binding_file.read_bytes()), before)
        client, calls = self.stop_client({**initial, "execution_generation": 4})
        self.scope["sys"].stdin = io.StringIO(json.dumps(request) + "\n")
        with self.assertRaises(SystemExit):
            exec(compile(ast.Module(body=[entry], type_ignores=[]), "native-stop-existing-main", "exec"), self.scope)
        self.assertEqual(events[-1]["status"], "unknown")
        self.assertNotIn("prompt.cancel", [method for method, _ in calls])
        self.assertEqual(cleanup_calls, [])
        self.assertEqual((state_file.read_bytes(), binding_file.read_bytes()), before)


if __name__ == "__main__":
    unittest.main()
