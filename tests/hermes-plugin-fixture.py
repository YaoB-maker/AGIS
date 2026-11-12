"""Native plugin contract tests; Hermes context is simulated, no model calls."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("agis_plugin", Path(__file__).resolve().parents[1] / "tools/hermes-agis-plugin/__init__.py")
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)


class Context:
    profile_name = "default"
    def __init__(self, cwd):
        self.cwd, self.tools = cwd, {}
    def session_cwd(self):
        return self.cwd
    def register_tool(self, **tool):
        self.tools[tool["name"]] = tool


class PluginTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.ctx = Context(self.home.name)
        plugin.register(self.ctx)

    def invoke(self, operation, args, **host):
        return json.loads(self.ctx.tools["agis_" + operation]["handler"](args, **host))

    def test_register_is_pure_and_does_not_override_tools(self):
        with patch.object(plugin, "connection", side_effect=AssertionError("read during register")), patch.object(plugin, "http_json", side_effect=AssertionError("network during register")):
            ctx = Context(self.home.name)
            plugin.register(ctx)
        self.assertEqual(set(ctx.tools), {"agis_" + op for op in plugin.OPERATIONS})
        for tool in ctx.tools.values():
            self.assertNotIn("override", tool)
            self.assertEqual(tool["schema"]["name"], tool["name"])
            self.assertFalse(tool["schema"]["parameters"]["additionalProperties"])

    def test_model_cannot_supply_host_context_or_transport(self):
        with patch.object(plugin, "http_json", side_effect=AssertionError("unexpected transport")):
            for field in ("sessionId", "taskId", "workspaceRoot", "admissionId", "toolToken", "endpoint", "parentLease"):
                self.assertEqual(self.invoke("dispatch", {field: "forged"})["code"], "invalid_request")

    def test_missing_bound_route_rejects_without_env_fallback(self):
        with patch.object(plugin, "bound_route", return_value=""), patch.object(plugin, "connection", side_effect=AssertionError("must not read credentials")):
            self.assertEqual(self.invoke("capabilities", {}, task_id="task1", session_id="session1")["code"], "context_unbound")

    def test_source_is_refreshed_per_invocation_and_result_is_returned_unchanged(self):
        calls = []
        def transport(url, **request):
            calls.append((url, request))
            return {"token": "b" * 64} if url.endswith("client-session") else {"status": "running", "cursor": 7}
        with patch.object(plugin, "bound_route", return_value="gui:session1"), patch.object(plugin, "connection", return_value={"endpoint": "http://127.0.0.1:1234", "toolToken": "a" * 64}), patch.object(plugin, "http_json", side_effect=transport):
            result = self.invoke("wait", {"batchId": "batch1", "timeoutMs": 0}, task_id="task1", session_id="session1")
            self.assertEqual(result, {"status": "running", "cursor": 7})
            self.invoke("status", {"batchId": "batch1"}, task_id="task2", session_id="session1")
        posts = [request for url, request in calls if url.endswith("native-tools")]
        self.assertEqual([p["body"]["source"]["taskId"] for p in posts], ["task1", "task2"])
        self.assertEqual(posts[0]["body"]["arguments"], {"batchId": "batch1", "timeoutMs": 0})
        self.assertNotIn("a" * 64, json.dumps(result))

    def test_network_error_has_no_retry_or_raw_exception_leak(self):
        with patch.object(plugin, "bound_route", return_value="gui:session1"), patch.object(plugin, "connection", return_value={"endpoint": "http://127.0.0.1:1234", "toolToken": "a" * 64}), patch.object(plugin, "http_json", side_effect=RuntimeError("private-token-value")) as transport:
            result = self.invoke("dispatch", {"protocolVersion": 1, "requestId": "request1", "authorizationId": "approval1", "tasks": []}, task_id="task1", session_id="session1")
        self.assertEqual(transport.call_count, 1)
        self.assertEqual(result, {"ok": False, "code": "native_tool_unavailable"})

    def test_connection_rejects_remote_origins_and_embedded_credentials(self):
        file = Path(self.home.name) / "connection.json"
        with patch.dict(plugin.os.environ, {"AGIS_TOOL_CONNECTION": str(file)}):
            for endpoint in ("https://127.0.0.1:1234", "http://example.com:1234", "http://localhost:1234", "http://secret@127.0.0.1:1234", "http://127.0.0.1:1234/path", "http://127.0.0.1:1234?token=secret"):
                file.write_text(json.dumps({"endpoint": endpoint, "toolToken": "a" * 64}), encoding="utf-8")
                with self.assertRaises(plugin.ToolError):
                    plugin.connection()


def integration(endpoint, token, cwd):
    ctx = Context(cwd)
    plugin.register(ctx)
    plugin.connection = lambda: {"endpoint": endpoint, "toolToken": token}
    plugin.bound_route = lambda: "gui:session1"
    host = {"task_id": "hosttask1", "session_id": "native1"}
    def invoke(op, args):
        return json.loads(ctx.tools["agis_" + op]["handler"](args, **host))
    results = [invoke("capabilities", {}), invoke("dispatch", {"protocolVersion": 1, "requestId": "request1", "authorizationId": "approval1", "tasks": []})]
    results += [invoke(op, {"batchId": "batch1", **({"timeoutMs": 0} if op == "wait" else {})}) for op in ("wait", "status", "cancel")]
    print(json.dumps(results))


def result_integration(endpoint, config, cwd):
    ctx = Context(cwd)
    plugin.register(ctx)
    plugin.connection = lambda: {"endpoint": endpoint, "toolToken": config["token"]}
    plugin.bound_route = lambda: "gui:session1"
    def invoke(op, args):
        return json.loads(ctx.tools["agis_" + op]["handler"](args, task_id="hosttask1", session_id="native1"))
    receipt = invoke("dispatch", config["input"])
    batch = receipt["batchId"]
    for _ in range(50):
        result = invoke("wait", {"batchId": batch, "timeoutMs": 100})
        if result.get("resultVersion") == 1:
            break
    # Explicitly simulate a caller rereading after losing the first response.
    print(json.dumps([receipt, result, invoke("status", {"batchId": batch}),
                      invoke("dispatch", config["input"]), invoke("status", {"batchId": batch})]))


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] in ("--integration", "--results"):
        config = json.loads(sys.stdin.read())
        if sys.argv[1] == "--integration":
            integration(sys.argv[2], config["token"], sys.argv[3])
        else:
            result_integration(sys.argv[2], config, sys.argv[3])
    else:
        unittest.main()
