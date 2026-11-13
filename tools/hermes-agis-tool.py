"""Native Hermes plugin. Tool results return through the initiating call."""
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

OPERATIONS = ('capabilities', 'dispatch', 'status', 'wait', 'cancel')
MAX_RESPONSE = 2_000_000


class ToolError(Exception):
    def __init__(self, code):
        self.code = code


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ToolError('redirect_rejected')


def connection():
    file = Path(os.environ.get('AGIS_TOOL_CONNECTION') or Path(__file__).with_name('connection.json'))
    try:
        if file.is_symlink() or file.stat().st_size > 8192:
            raise ToolError('invalid_connection')
        value = json.loads(file.read_text(encoding='utf-8'))
        url = urlsplit(value['endpoint'])
        if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', '::1')
                or url.port is None or not 1 <= url.port <= 65535
                or url.username or url.password or url.path not in ('', '/')
                or url.query or url.fragment or not re.fullmatch(r'[a-f0-9]{64}', value['toolToken'])):
            raise ToolError('invalid_connection')
        return value
    except ToolError:
        raise
    except Exception:
        raise ToolError('context_unbound') from None


def bound_route():
    from gateway.session_context import bound_session_key
    return bound_session_key()


def call(ctx, operation, args, *, task_id=None, session_id=None):
    allowed = {'capabilities': set(), 'dispatch': {'requestId', 'tasks'},
               'status': {'taskId'}, 'wait': {'taskId', 'cursor', 'timeoutMs'}, 'cancel': set()}
    if operation not in allowed or not isinstance(args, dict) or set(args) - allowed[operation]:
        raise ToolError('invalid_request')
    timeout = args.get('timeoutMs', 1000) if operation == 'wait' else 0
    if type(timeout) is not int or not 0 <= timeout <= 30000:
        raise ToolError('invalid_request')
    route, cwd, profile = bound_route(), ctx.session_cwd(), ctx.profile_name
    if not all(isinstance(value, str) and value for value in (route, cwd, profile, task_id, session_id)):
        raise ToolError('context_unbound')
    source = {'sessionId': session_id, 'taskId': task_id, 'sessionKey': route,
              'workspaceRoot': str(Path(cwd).resolve(strict=True)), 'profile': profile}
    config = connection()
    request = Request(config['endpoint'].rstrip('/') + '/api/native-tools',
                      data=json.dumps({'operation': operation, 'arguments': args, 'source': source}).encode('utf-8'),
                      headers={'Content-Type': 'application/json', 'X-AGIS-Tool-Token': config['toolToken']})
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        response = opener.open(request, timeout=5 + timeout / 1000)
    except HTTPError as error:
        response = error
    with response:
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ToolError('response_too_large')
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ToolError('invalid_response')
        if response.code >= 400:
            code = value.get('code', 'host_rejected')
            raise ToolError(code if isinstance(code, str) and re.fullmatch(r'[a-z_]{1,80}', code) else 'host_rejected')
        return value


def schema(operation):
    if operation == 'dispatch':
        properties = {'requestId': {'type': 'string'}, 'tasks': {'type': 'array', 'minItems': 1,
            'items': {'type': 'object', 'additionalProperties': False, 'properties': {
                'taskId': {'type': 'string'}, 'role': {'type': 'string', 'enum': ['execute', 'verify']},
                'connectionId': {'type': 'string'}, 'revision': {'type': 'integer', 'minimum': 1},
                'goal': {'type': 'string'}, 'allowedPaths': {'type': 'array', 'items': {'type': 'string'}},
                'acceptance': {'type': 'array', 'items': {'type': 'string'}},
                'dependsOn': {'type': 'array', 'items': {'type': 'string'}}, 'budgetMs': {'type': 'integer', 'minimum': 1}},
                'required': ['taskId', 'role', 'connectionId', 'revision', 'goal', 'allowedPaths', 'acceptance', 'dependsOn', 'budgetMs']}}}
    elif operation in ('status', 'wait'):
        properties = {'taskId': {'type': 'string'}}
        if operation == 'wait':
            properties.update({'cursor': {'type': 'integer', 'minimum': 0},
                               'timeoutMs': {'type': 'integer', 'minimum': 0, 'maximum': 30000}})
    else:
        properties = {}
    required = ['requestId', 'tasks'] if operation == 'dispatch' else ['taskId'] if operation in ('wait', 'status') else []
    return {'name': 'agis_' + operation, 'description': 'AGIS ' + operation + ' using frozen host authorization.',
            'parameters': {'type': 'object', 'properties': properties, 'required': required, 'additionalProperties': False}}


def register(ctx):
    for operation in OPERATIONS:
        def handler(args, *, task_id=None, session_id=None, _operation=operation, **kwargs):
            try:
                result = call(ctx, _operation, args, task_id=task_id, session_id=session_id)
            except ToolError as error:
                result = {'ok': False, 'code': error.code}
            except Exception:
                result = {'ok': False, 'code': 'native_tool_unavailable'}
            return json.dumps(result, ensure_ascii=False)
        ctx.register_tool(name='agis_' + operation, toolset='agis', schema=schema(operation), handler=handler, is_async=False)
