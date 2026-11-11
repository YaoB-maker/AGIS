"""AGIS 对 Hermes AIAgent 的有限回合桥接；不启动 gateway 或个人会话。"""
import contextlib
import json
import os
import sys
import uuid

for stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(encoding="utf-8", errors="strict")
OUTPUT = sys.stdout


def emit(event):
    OUTPUT.write(json.dumps(event, ensure_ascii=False) + "\n")
    OUTPUT.flush()


def main():
    prompt = sys.stdin.read()
    session_id = "agis-" + uuid.uuid4().hex
    agent = None
    try:
        root = os.environ["AGIS_HERMES_SOURCE"]
        sys.path.insert(0, root)
        # 使用已安装且经修复的依赖；每个业务回合不触发软件更新。
        os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
        with contextlib.redirect_stdout(sys.stderr):
            import hermes_bootstrap  # noqa: F401 -- 激活当前安装的运行依赖
            from run_agent import AIAgent

            agent = AIAgent(
                model=os.environ["AGIS_HERMES_INFERENCE_MODEL"],
                provider="custom",
                base_url=os.environ["OPENAI_BASE_URL"],
                api_key=os.environ["OPENAI_API_KEY"],
                enabled_toolsets=["memory", "skills", "session_search"],
                max_iterations=int(os.environ.get("AGIS_HERMES_MAX_TURNS", "12")),
                run_budget_seconds=int(os.environ.get("AGIS_HERMES_RUN_BUDGET", "120")),
                quiet_mode=True,
                ephemeral_system_prompt=(
                    "你在这里是 AGIS 面向用户的 Hermes 主 Agent（主控）。"
                    "你的职责是沟通、理解、规划、协调和复盘，业务执行器是由你通过 AGIS 组织的其他会话。"
                    "向用户介绍时称为 Hermes 主 Agent，不要误称业务子 Agent。"
                    "除非用户询问诊断细节，否则不展示 profile 哈希、安装路径等内部标识。"
                ),
                skip_context_files=True,
                skip_background_review=True,
                session_id=session_id,
                cwd=os.getcwd(),
                tool_start_callback=lambda name, *args, **kwargs: emit({"type": "tool_use", "name": str(name)}),
            )
            emit({"type": "system", "subtype": "init", "session_id": session_id, "runtime": "AIAgent"})
            result = agent.run_conversation(prompt)
        completed = result.get("completed") is True and not result.get("failed") and not result.get("interrupted")
        text = str(result.get("final_response") or "")
        exit_code = 0 if completed and text else 1
        emit({
            "type": "result", "session_id": session_id, "exit_code": exit_code,
            "text": text, "error": None if exit_code == 0 else str(result.get("error") or "Hermes 未完成本回合"),
            "tokens": {"input": result.get("input_tokens"), "output": result.get("output_tokens")},
        })
        return exit_code
    except Exception as error:
        emit({"type": "result", "session_id": session_id, "exit_code": 1, "text": "", "error": str(error)})
        return 1
    finally:
        if agent is not None:
            with contextlib.suppress(Exception), contextlib.redirect_stdout(sys.stderr):
                close = getattr(agent, "close", None)
                if callable(close):
                    close()


if __name__ == "__main__":
    sys.exit(main())
