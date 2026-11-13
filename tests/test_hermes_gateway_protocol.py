"""Pure protocol tests: load only the AST class, never Hermes imports or a session."""
import ast
import asyncio
from pathlib import Path
import unittest


class PromptGenerationTests(unittest.TestCase):
    def setUp(self):
        source = Path(__file__).resolve().parents[1] / "tools" / "hermes-gateway.py"
        self.tree = ast.parse(source.read_text(encoding="utf-8"))
        nodes = [node for node in self.tree.body
                 if isinstance(node, ast.ClassDef) and node.name == "PromptGenerations"]
        self.assertEqual(len(nodes), 1, "gateway needs generation-bound pending prompt state")
        namespace = {}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), namespace)
        self.prompts = namespace["PromptGenerations"]()

    def test_old_answer_is_not_rebound_to_current_generation(self):
        self.prompts.request("same", "approval", 10)
        self.prompts.request("same", "approval", 11)
        for generation in (10, None, True, "11"):
            self.assertIsNone(self.prompts.response({"prompt_id": "same", "execution_generation": generation}))
        self.assertEqual(self.prompts.response({"prompt_id": "same", "execution_generation": 11}),
                         {"kind": "approval", "generation": 11})

    def test_old_settled_does_not_remove_new_question(self):
        self.prompts.request("same", "clarify", 10)
        self.prompts.request("same", "clarify", 11)
        self.assertFalse(self.prompts.settle("same", 10))
        self.assertIsNotNone(self.prompts.response({"prompt_id": "same", "execution_generation": 11}))
        self.assertTrue(self.prompts.settle("same", 11))
        self.assertFalse(self.prompts.settle("same", 11))

    def test_duplicate_requests_do_not_reopen_settled_or_superseded_prompts(self):
        self.assertTrue(self.prompts.request("same", "clarify", 1))
        self.assertFalse(self.prompts.request("same", "clarify", 1))
        self.assertTrue(self.prompts.request("same", "clarify", 2))
        self.assertFalse(self.prompts.request("same", "clarify", 1))
        self.assertTrue(self.prompts.settle("same", 2))
        self.assertFalse(self.prompts.request("same", "clarify", 2))

    def test_invalid_generations_cannot_authorize_a_response(self):
        for generation in (None, True, False, {}, [], "", "11", "opaque", -1, 1.5, 9007199254740992):
            self.assertFalse(self.prompts.request("same", "approval", generation))
        self.assertIsNone(self.prompts.response({"prompt_id": "same"}))

    def test_unseen_older_request_cannot_replace_current_or_revive_after_settled(self):
        self.assertTrue(self.prompts.request("same", "clarify", 2))
        self.assertFalse(self.prompts.request("same", "clarify", 1))
        self.assertFalse(self.prompts.settle("same", 1))
        self.assertIsNotNone(self.prompts.response({"prompt_id": "same", "execution_generation": 2}))
        self.assertTrue(self.prompts.settle("same", 3))
        for generation in (0, 1, 2, 3):
            self.assertFalse(self.prompts.request("same", "clarify", generation))
        self.assertIsNone(self.prompts.response({"prompt_id": "same", "execution_generation": 2}))
        self.assertTrue(self.prompts.request("same", "clarify", 4))
        self.assertTrue(self.prompts.settle("settled-first", 5))
        self.assertFalse(self.prompts.request("settled-first", "clarify", 4))
        self.assertFalse(self.prompts.request("settled-first", "clarify", 5))
        self.assertTrue(self.prompts.request("settled-first", "clarify", 6))

    def test_actual_gateway_event_handler_carries_generation_and_ignores_old_settled(self):
        handler = next(node for node in ast.walk(self.tree)
                       if isinstance(node, ast.FunctionDef) and node.name == "process_event")
        events = []
        scope = {"sid": "fixture", "admission": "fixture", "pending": self.prompts,
                 "emit": lambda event_type, **values: events.append({"type": event_type, **values})}
        exec(compile(ast.Module(body=[handler], type_ignores=[]), "gateway-event", "exec"), scope)
        def event(kind, generation):
            scope["process_event"]({"session_id": "fixture", "type": kind,
                                    "execution_generation": generation,
                                    "payload": {"prompt_id": "same", "question": "fixture"}})
        event("approval.request", 10)
        event("approval.request", 10)
        event("approval.request", 11)
        event("approval.settled", 10)
        event("approval.settled", 11)
        event("approval.settled", 11)
        self.assertEqual([(item["type"], item["executionGeneration"]) for item in events],
                         [("native_request", 10), ("native_request", 11), ("native_settled", 11)])

    def test_actual_response_handler_rejects_old_generation_without_any_rpc(self):
        branch = next(node for node in ast.walk(self.tree)
                      if isinstance(node, ast.If) and isinstance(node.test, ast.BoolOp)
                      and any(isinstance(part, ast.Compare)
                              and any(isinstance(value, ast.Constant) and value.value == "respond"
                                      for value in part.comparators) for part in node.test.values))
        function = ast.parse("async def respond(command, pending, client, sid, emit):\n    pass\n").body[0]
        function.body = [ast.For(target=ast.Name(id="command", ctx=ast.Store()),
                                iter=ast.List(elts=[ast.Name(id="command", ctx=ast.Load())], ctx=ast.Load()),
                                body=branch.body, orelse=[])]
        scope = {}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[function], type_ignores=[])), "gateway-response", "exec"), scope)
        calls, events = [], []
        class Client:
            async def rpc(self, method, **values):
                calls.append((method, values))
        self.prompts.request("same", "clarify", 11)
        emit = lambda event_type, **values: events.append({"type": event_type, **values})
        for generation in (10, None):
            asyncio.run(scope["respond"]({"prompt_id": "same", "execution_generation": generation,
                                          "answer": "fixture", "request_id": "old"}, self.prompts, Client(), "fixture", emit))
        self.assertEqual(calls, [])
        self.assertTrue(all(event["ok"] is False for event in events))
        asyncio.run(scope["respond"]({"prompt_id": "same", "execution_generation": 11,
                                      "answer": "fixture", "request_id": "current"}, self.prompts, Client(), "fixture", emit))
        self.assertEqual(calls[0][1]["execution_generation"], 11)
        self.assertTrue(events[-1]["ok"])

    def replay_fixture(self, snapshot, receipt=None):
        refresh = next((node for node in self.tree.body
                        if isinstance(node, ast.AsyncFunctionDef) and node.name == "refresh_prompt_snapshot"), None)
        self.assertIsNotNone(refresh, "replay gap needs authoritative snapshot reconciliation")
        handler = next(node for node in ast.walk(self.tree)
                       if isinstance(node, ast.FunctionDef) and node.name == "process_event")
        if receipt is None:
            receipt = {"status": "started", "execution_generation": 3, "admission_id": "original-admission", "ref": {"session_id": "fixture"}}
        events, calls = [], []
        replay = {"needed": False}
        scope = {"sid": "fixture", "admission": "original-admission", "pending": self.prompts, "replay": replay, "request": {}, "binding": None, "state": None,
                 "emit": lambda event_type, **values: events.append({"type": event_type, **values})}
        exec(compile(ast.Module(body=[handler, refresh], type_ignores=[]), "gateway-replay", "exec"), scope)
        class Client:
            async def rpc(self, method, **values):
                calls.append((method, values))
                return receipt if method == "prompt.receipt" else snapshot
        return scope, events, calls, replay, Client()

    def test_replay_gap_resumes_original_session_and_restores_missing_questions(self):
        snapshot = {"session_id": "fixture", "prompts": [
            {"prompt_id": "new", "kind": "clarify", "execution_generation": 3, "question": "recovered"},
            {"prompt_id": "changed", "kind": "approval", "execution_generation": 3, "choices": ["once", "deny"]}]}
        scope, events, calls, replay, client = self.replay_fixture(snapshot)
        self.prompts.request("gone", "approval", 1)
        self.prompts.request("changed", "approval", 2)
        scope["process_event"]({"session_id": "fixture", "type": "session.replay_gap"})
        self.assertTrue(replay["needed"])
        branch = next(node for node in ast.walk(self.tree)
                      if isinstance(node, ast.If) and isinstance(node.test, ast.Subscript)
                      and isinstance(node.test.value, ast.Name) and node.test.value.id == "replay")
        function = ast.parse("async def refresh_once():\n    pass\n").body[0]
        function.body = [branch]
        scope["client"] = client
        exec(compile(ast.fix_missing_locations(ast.Module(body=[function], type_ignores=[])), "gateway-replay-loop", "exec"), scope)
        asyncio.run(scope["refresh_once"]())
        self.assertFalse(replay["needed"])
        asyncio.run(scope["refresh_once"]())
        self.assertEqual(calls, [("prompt.receipt", {"session_id": "fixture", "admission_id": "original-admission"}), ("session.resume", {"session_id": "fixture"})])
        self.assertIsNone(self.prompts.response({"prompt_id": "gone", "execution_generation": 1}))
        self.assertIsNone(self.prompts.response({"prompt_id": "changed", "execution_generation": 2}))
        self.assertIsNotNone(self.prompts.response({"prompt_id": "changed", "execution_generation": 3}))
        self.assertIsNotNone(self.prompts.response({"prompt_id": "new", "execution_generation": 3}))
        self.assertIn(("native_settled", "gone", 1), [(event["type"], event.get("promptId"), event.get("executionGeneration")) for event in events])

    def test_missing_or_wrong_session_snapshot_cannot_claim_recovery_or_clear_pending(self):
        for snapshot in (None, {}, {"session_id": "fixture"}, {"session_id": "fixture", "prompts": None},
                         {"session_id": "other", "prompts": []}):
            with self.subTest(snapshot=snapshot):
                scope, events, calls, replay, client = self.replay_fixture(snapshot)
                self.prompts.request("current", "clarify", 10)
                if not isinstance(snapshot, dict) or snapshot.get("session_id") != "fixture":
                    with self.assertRaises(RuntimeError):
                        asyncio.run(scope["refresh_prompt_snapshot"](client, "fixture", "original-admission", self.prompts, scope["process_event"], scope["emit"]))
                else:
                    self.assertFalse(asyncio.run(scope["refresh_prompt_snapshot"](client, "fixture", "original-admission", self.prompts, scope["process_event"], scope["emit"])))
                self.assertIsNotNone(self.prompts.response({"prompt_id": "current", "execution_generation": 10}))
                self.assertFalse(any(event["type"] == "native_settled" for event in events))
                self.assertFalse(any("已根据" in event.get("text", "") for event in events))
                self.assertEqual(calls, [("prompt.receipt", {"session_id": "fixture", "admission_id": "original-admission"}), ("session.resume", {"session_id": "fixture"})])

    def test_terminal_unknown_or_generationless_original_admission_never_restores_next_turn(self):
        snapshot = {"session_id": "fixture", "prompts": [{"prompt_id": "next-turn", "kind": "approval", "execution_generation": 4}]}
        for receipt in ({"status": "terminal", "execution_generation": 3},
                        {"status": "unknown", "execution_generation": 4},
                        {"status": "started"}, {"status": "started", "execution_generation": "4"},
                        {"status": "started", "execution_generation": 4, "admission_id": "other-admission"},
                        {"status": "started", "execution_generation": 4, "admission_id": "original-admission", "ref": {"session_id": "other"}}):
            with self.subTest(receipt=receipt):
                scope, events, calls, replay, client = self.replay_fixture(snapshot, receipt)
                restored = asyncio.run(scope["refresh_prompt_snapshot"](client, "fixture", "original-admission", self.prompts, scope["process_event"], scope["emit"]))
                self.assertFalse(restored)
                self.assertEqual(calls, [("prompt.receipt", {"session_id": "fixture", "admission_id": "original-admission"})])
                self.assertFalse(any(event["type"] in ("native_request", "native_settled") for event in events))

    def test_snapshot_from_other_execution_generation_cannot_enter_original_admission(self):
        for prompt in ({"prompt_id": "next-turn", "kind": "clarify", "execution_generation": 4},
                       {"prompt_id": "next-turn", "kind": "clarify", "execution_generation": 3, "admission_id": "other-admission"}):
            with self.subTest(prompt=prompt):
                snapshot = {"session_id": "fixture", "prompts": [prompt]}
                scope, events, calls, replay, client = self.replay_fixture(snapshot)
                self.prompts.request("current", "clarify", 3)
                self.assertFalse(asyncio.run(scope["refresh_prompt_snapshot"](client, "fixture", "original-admission", self.prompts, scope["process_event"], scope["emit"])))
                self.assertIsNotNone(self.prompts.response({"prompt_id": "current", "execution_generation": 3}))
                self.assertIsNone(self.prompts.response({"prompt_id": "next-turn", "execution_generation": prompt["execution_generation"]}))
                self.assertFalse(any(event["type"] in ("native_request", "native_settled") for event in events))


if __name__ == "__main__":
    unittest.main()
