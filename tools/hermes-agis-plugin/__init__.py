"""Hermes native plugin: tools return through the original tool call, never submit prompts."""
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

MAX_RESPONSE = 2_000_000
OPERATIONS = ("capabilities", "dispatch", "status", "wait", "cancel")


class ToolError(Exception):
    def __init__(self, code):
        self.code = code


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ToolError("redirect_rejected")


def connection():
    # This is a host-installed file, never a model argument. No credentials in schema.
    file = Path(os.environ.get("AGIS_TOOL_CONNECTION") or Path(__file__).with_name("connection.json"))
    try:
        if file.is_symlink() or file.stat().st_size > 8192:
            raise ToolError("invalid_connection")
        config = json.loads(file.read_text(encoding="utf-8"))
        parsed = urlsplit(config["endpoint"])
        if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1")
                or parsed.port is None or not 1 <= parsed.port <= 65535
                or parsed.username or parsed.password or parsed.path not in ("", "/")
                or parsed.query or parsed.fragment
                or not re.fullmatch(r"[a-f0-9]{64}", config["toolToken"])):
            raise ToolError("invalid_connection")
        return {"endpoint": config["endpoint"].rstrip("/"), "toolToken": config["toolToken"]}
    except ToolError:
        raise
    except Exception:
        raise ToolError("context_unbound") from None


def http_json(url, *, headers, body=None, timeout=5):
    # Never use a machine proxy or follow redirects with local credentials.
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request(url, data=None if body is None else json.dumps(body).encode("utf-8"), headers=headers)
    try:
        response = opener.open(request, timeout=timeout)
    except HTTPError as error:
        response = error
    with response:
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ToolError("response_too_large")
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ToolError("invalid_response")
        if response.code >= 400:
            code = result.get("code", "host_rejected")
            raise ToolError(code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,80}", code) else "host_rejected")
        return result


def bound_route():
    # Import at invocation time, after Hermes has installed the tool's scoped context.
    from gateway.session_context import bound_session_key
    return bound_session_key()


def call(ctx, operation, args, *, task_id=None, session_id=None):
    if not isinstance(args, dict):
        raise ToolError("invalid_request")
    allowed = {"capabilities": set(), "dispatch": {"protocolVersion", "requestId", "authorizationId", "tasks"},
               "status": {"batchId"}, "wait": {"batchId", "after", "timeoutMs"}, "cancel": {"batchId"}}[operation]
    if set(args) - allowed:
        raise ToolError("invalid_request")
    if operation == "wait":
        timeout = args.get("timeoutMs", 1000)
        if type(timeout) is not int or not 0 <= timeout <= 30000:
            raise ToolError("invalid_request")
    else:
        timeout = 0
    route = bound_route()
    cwd = ctx.session_cwd()
    if not all(isinstance(value, str) and value for value in (task_id, session_id, route, cwd, ctx.profile_name)):
        raise ToolError("context_unbound")
    source = {"taskId": task_id, "sessionId": session_id, "sessionKey": route,
              "workspaceRoot": str(Path(cwd).resolve(strict=True)), "profile": ctx.profile_name}
    config = connection()
    session = http_json(config["endpoint"] + "/api/client-session", headers={"X-AGIS-Client": "1"})
    token = session.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        raise ToolError("invalid_response")
    return http_json(config["endpoint"] + "/api/native-tools",
                     headers={"Content-Type": "application/json", "X-AGIS-Client-Token": token,
                              "X-AGIS-Tool-Token": config["toolToken"]},
                     body={"operation": operation, "arguments": args, "source": source},
                     timeout=5 + timeout / 1000)


def schema(operation):
    if operation == "dispatch":
        properties = {"protocolVersion": {"type": "integer", "enum": [1]}, "requestId": {"type": "string"},
                      "authorizationId": {"type": "string"}, "tasks": {"type": "array", "minItems": 1, "maxItems": 4,
                      "items": {"type": "object", "additionalProperties": False,
                                "properties": {"id": {"type": "string"}, "role": {"type": "string", "enum": ["execute", "verify"]},
                                               "goal": {"type": "string"}, "adapterId": {"type": "string"},
                                               "allowedPaths": {"type": "array", "items": {"type": "string"}},
                                               "acceptance": {"type": "array", "items": {"type": "string"}},
                                               "dependsOn": {"type": "array", "items": {"type": "string"}}, "budgetMs": {"type": "integer"},
                                               "sourceTaskIds": {"type": "array", "items": {"type": "string"}}},
                                "required": ["id", "role", "goal", "adapterId", "allowedPaths", "acceptance", "dependsOn", "budgetMs"]}}}
        required = list(properties)
    elif operation == "capabilities":
        properties, required = {}, []
    else:
        properties, required = {"batchId": {"type": "string"}}, ["batchId"]
        if operation == "wait":
            properties.update({"after": {"type": "integer", "minimum": 0}, "timeoutMs": {"type": "integer", "minimum": 0, "maximum": 30000}})
    return {"name": "agis_" + operation,
            "description": "AGIS " + operation + ": explicit host-authorized tasks; wait expiry never retries or cancels work.",
            "parameters": {"type": "object", "properties": properties, "required": required, "additionalProperties": False}}


def register(ctx):
    # Registration has no network, file, model, profile or permission side effects.
    for operation in OPERATIONS:
        def handler(args, *, task_id=None, session_id=None, _operation=operation, **kwargs):
            try:
                result = call(ctx, _operation, args, task_id=task_id, session_id=session_id)
            except ToolError as error:
                result = {"ok": False, "code": error.code}
            except Exception:
                # Raw transport/config exceptions can contain credentials or private paths.
                result = {"ok": False, "code": "native_tool_unavailable"}
            return json.dumps(result, ensure_ascii=False)
        ctx.register_tool(name="agis_" + operation, toolset="agis", schema=schema(operation), handler=handler, is_async=False)
