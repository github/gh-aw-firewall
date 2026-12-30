import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const entrypoint = path.join(
  __dirname,
  '..',
  '..',
  'containers',
  'enclave',
  'agent-entrypoint.py',
);

const harness = String.raw`
import errno
import importlib.util
import io
import json
import os
from pathlib import Path

spec = importlib.util.spec_from_file_location("agent_entrypoint", os.environ["ENTRYPOINT"])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

root = Path(os.environ["HARNESS_ROOT"])
scenario = os.environ["SCENARIO"]
if scenario == "root-engine":
    module.os.geteuid = lambda: 0
os.environ["PATH"] = os.environ["TEST_PATH"]
module.SEED_DIR = root / "seed"
module.TASK_PATH = root / "task.txt"
module.SCHEMA_PATH = root / "schema.json"
module.OUT_PATH = root / "out"
module.OUTPUT_DIR = root
module.SESSION_LOG_PATH = root / "session.jsonl"
module.AGENT_DIR = root / "agent"
module.TEMP_DIR = root / "tmp"
module.SHARED_MEMORY_DIR = root / "shm"
module.STORAGE_PROBE_PATH = root / "probe.jsonl"
module.COPILOT_BIN = str(root / "copilot")
module.CODEX_BIN = str(root / "codex")
module.CLAUDE_BIN = str(root / "claude")
module.GITHUB_AGENT_ID_PATH = root / "github-agent-id"
module.GITHUB_BEARER_PATH = root / "github-bearer"
module.GITHUB_MCP_CONFIG_PATH = module.AGENT_DIR / "github-mcp.json"

if scenario.startswith("session-log-"):
    def fail():
        raise OSError(errno.ENOSPC, os.environ["TEST_API_TOKEN"], os.environ["PRIVATE_PATH"])
    class Handle:
        def write(self, data):
            if scenario.startswith("session-log-write"):
                fail()
        def __enter__(self):
            return self
        def __exit__(self, exc_type, exc_value, traceback):
            self.close()
        def close(self):
            if scenario in ("session-log-close", "session-log-close-from-except"):
                fail()
    class Log:
        def stat(self):
            if scenario == "session-log-stat":
                fail()
            return type("Stat", (), {"st_size": 0})()
        def open(self, mode):
            if scenario == "session-log-open":
                fail()
            return Handle()
    module.SESSION_LOG_PATH = Log()
    original_stderr = module.sys.stderr
    captured = io.StringIO()
    module.sys.stderr = captured
    if scenario == "session-log-write-operation":
        module.safe_os_error(
            OSError(errno.EACCES, os.environ["TEST_API_TOKEN"], os.environ["PRIVATE_PATH"]),
            "output-read-open",
        )
    elif scenario == "session-log-close-from-except":
        try:
            fail()
        except OSError as error:
            module.safe_os_error(error, "output-read-open")
    elif scenario == "session-log-write-failure":
        module.append_event({"event": "failure", "category": "result-empty"})
    else:
        module.append_event({"event": "success"})
    module.sys.stderr = original_stderr
    print(json.dumps({
        "exitCode": 0, "transcript": captured.getvalue(),
        "transcriptBytes": len(captured.getvalue()), "output": "",
    }))
    raise SystemExit(0)

if scenario == "github-config":
    module.AGENT_DIR.mkdir()
    module.GITHUB_AGENT_ID_PATH.write_text(
        os.environ["TEST_GITHUB_AGENT_ID"],
        encoding="ascii",
    )
    module.configure_github_mcp()
    print(json.dumps({
        "exitCode": 0,
        "transcript": module.redact_diagnostics(os.environ["TEST_GITHUB_AGENT_ID"]),
        "transcriptBytes": 0,
        "output": module.GITHUB_MCP_CONFIG_PATH.read_text(encoding="utf-8"),
    }))
    raise SystemExit(0)

if scenario == "boolean-secrets":
    os.environ["BOOLEAN_TOKEN"] = "true"
    os.environ["BOOLEAN_KEY"] = "false"
    os.environ["BOOLEAN_SECRET"] = "0"
    os.environ["BOOLEAN_CREDENTIAL"] = "1"
    os.environ["ORDINARY_TOKEN"] = "ordinary-secret"
    print(json.dumps({
        "exitCode": 0,
        "transcript": module.redact_diagnostics(
            "true false 0 1 ordinary-secret"
        ),
        "transcriptBytes": 0,
        "output": "",
    }))
    raise SystemExit(0)

if scenario == "bounds":
    module.SESSION_LOG_PATH.write_text("", encoding="utf-8")
    completed = module.subprocess.CompletedProcess(
        [],
        1,
        ("é" * module.MAX_TRANSCRIPT_BYTES).encode("utf-8"),
        b"x" * module.MAX_TRANSCRIPT_BYTES,
    )
    module.append_engine_result(completed)
    for index in range(10):
        module.append_event({
            "event": "large",
            "index": index,
            "value": "é" * (module.MAX_TRANSCRIPT_BYTES // 8),
        })
    transcript = module.SESSION_LOG_PATH.read_text(encoding="utf-8")
    print(json.dumps({
        "exitCode": 0,
        "transcript": transcript,
        "transcriptBytes": len(transcript.encode("utf-8")),
        "output": "",
    }))
    raise SystemExit(0)

module.SEED_DIR.mkdir()
module.AGENT_DIR.mkdir()
module.TEMP_DIR.mkdir()
module.SHARED_MEMORY_DIR.mkdir()
module.TASK_PATH.write_text(os.environ["PRIVATE_TASK"], encoding="utf-8")
module.SCHEMA_PATH.write_text('{"type":"boolean"}', encoding="utf-8")
module.OUT_PATH.write_text("", encoding="utf-8")
module.OUT_PATH.chmod(0o600)
if scenario.startswith("output-alias") or scenario == "verify-io":
    module.OUTPUT_DIR = root / "output"
    module.OUTPUT_DIR.mkdir()
    module.OUT_PATH.unlink()
    (module.OUTPUT_DIR / "out").write_bytes(b"")
    module.OUT_PATH.symlink_to(module.OUTPUT_DIR / "out")
module.SESSION_LOG_PATH.write_text("", encoding="utf-8")
module.GITHUB_AGENT_ID_PATH.write_text(os.environ["TEST_GITHUB_AGENT_ID"], encoding="ascii")
module.GITHUB_BEARER_PATH.write_text("private-delegated-bearer-sentinel", encoding="ascii")

if scenario in ("injected-io", "verify-io"):
    original_operation = module.file_operation
    def injected_operation(operation, action, *, fatal=True):
        if operation.endswith("-open") and operation.rsplit("-", 1)[0] + "-close" == os.environ["FAULT_OPERATION"]:
            class CloseProxy:
                def __init__(self, handle):
                    self.handle = handle
                def __getattr__(self, name):
                    return getattr(self.handle, name)
                def __enter__(self):
                    return self
                def __exit__(self, exc_type, exc_value, traceback):
                    self.close()
                def close(self):
                    self.handle.close()
                    raise OSError(
                        int(os.environ.get("FAULT_ERRNO", str(errno.EIO))),
                        "unsafe detail " + os.environ["TEST_API_TOKEN"],
                        os.environ["PRIVATE_PATH"],
                    )
            return CloseProxy(original_operation(operation, action, fatal=fatal))
        if operation != os.environ["FAULT_OPERATION"]:
            return original_operation(operation, action, fatal=fatal)
        def fail():
            raise OSError(
                int(os.environ.get("FAULT_ERRNO", str(errno.EIO))),
                "unsafe detail " + os.environ["TEST_API_TOKEN"],
                os.environ["PRIVATE_PATH"],
            )
        return original_operation(operation, fail, fatal=fatal)
    module.file_operation = injected_operation
    original_diagnostic_file = module.diagnostic_file
    def injected_diagnostic_file(path, operation, mode, *, fatal=True):
        class OpenPath:
            def open(self, requested_mode):
                return injected_operation(
                    f"{operation}-open", lambda: path.open(requested_mode), fatal=fatal,
                )
        return original_diagnostic_file(OpenPath(), operation, mode, fatal=fatal)
    module.diagnostic_file = injected_diagnostic_file

original_engine_result = module.append_engine_result
def engine_result(completed):
    if scenario == "output-oversized":
        module.OUT_PATH.write_bytes(b"x" * 1025)
    elif scenario == "output-at-limit":
        module.OUT_PATH.write_bytes(b" " * 1020 + b"true")
    elif scenario == "output-invalid-utf8":
        module.OUT_PATH.write_bytes(b"\xff")
    elif scenario == "output-whitespace":
        module.OUT_PATH.write_bytes(b" \n\t ")
    elif scenario == "output-missing":
        module.OUT_PATH.unlink()
    elif scenario == "output-directory":
        module.OUT_PATH.unlink()
        module.OUT_PATH.mkdir()
    elif scenario == "output-mode":
        module.OUT_PATH.chmod(0o640)
    elif scenario == "probe-output-empty":
        module.OUT_PATH.write_bytes(b"")
    elif scenario == "output-alias-wrong":
        other = root / "other"
        other.write_bytes(b"false")
        module.OUT_PATH.unlink()
        module.OUT_PATH.symlink_to(other)
    elif scenario == "output-alias-regular":
        module.OUT_PATH.unlink()
        module.OUT_PATH.write_bytes(b"true")
    elif scenario == "output-alias-broken":
        (module.OUTPUT_DIR / "out").unlink()
    elif scenario == "output-alias-empty":
        (module.OUTPUT_DIR / "out").write_bytes(b"")
    return original_engine_result(completed)
module.append_engine_result = engine_result

if scenario != "missing-copilot":
    copilot = Path(module.engine_binary(os.environ["AWF_ENCLAVE_AGENT_ENGINE"]))
    if scenario == "timeout":
        copilot.write_text("#!/bin/sh\nsleep 30 &\nwait\n", encoding="utf-8")
    elif scenario.startswith("claude-startup-error") or scenario == "claude-error-after-init":
        copilot.write_text(
            "#!/usr/bin/python3\nimport os, sys\n"
            + ("print('{\"type\":\"system\",\"subtype\":\"init\"}', flush=True)\n"
               if scenario == "claude-error-after-init" else "")
            + ("sys.stderr.write('x' * (512 * 1024))\n"
               if scenario == "claude-startup-error-flood" else "")
            + "sys.stderr.write(os.environ['STARTUP_STDERR'])\n"
            + "sys.exit(int(os.environ.get('NATIVE_EXIT', '1')))\n",
            encoding="utf-8",
        )
    elif scenario.startswith("claude-stream"):
        stream_events = [
            {"type": ["untrusted"]},
            {"type": "system", "subtype": "init", "permissionMode": {"private": "PRIVATE_MODE"},
             "tools": ["Bash"], "cwd": "PRIVATE_PATH", "apiKeySource": "PRIVATE_KEY"},
            {"type": "system", "subtype": "init", "permissionMode": "default", "tools": ["Bash"]},
            {"type": "stream_event", "event": {"type": "message_start", "message": "PRIVATE_MODEL"}},
            {"type": "assistant", "message": {"content": [
                {"type": "tool_use", "name": "Bash", "input": {"command": "PRIVATE_COMMAND"}},
                {"type": "text", "text": "PRIVATE_MODEL"},
            ]}},
            {"type": "user", "message": {"content": [
                {"type": "tool_result", "content": "PRIVATE_SUCCESS", "is_error": False},
                {"type": "tool_result", "content": "PRIVATE_REPOSITORY", "is_error": True},
            ]}},
            {"type": "system", "subtype": "api_retry", "error_status": 529, "error": "PRIVATE_HEADER"},
            {"type": "result", "is_error": True,
             "permission_denials": [{"tool_name": "Bash", "tool_input": "PRIVATE_COMMAND"}]},
        ]
        if "CLAUDE_EVENTS" in os.environ:
            stream_events = json.loads(os.environ["CLAUDE_EVENTS"].replace(
                '"/awf/out"', json.dumps(str(module.OUT_PATH))))
        copilot.write_text(
            "#!/usr/bin/python3\nimport json, sys, time\n"
            + ("sys.stdout.write('x' * (512 * 1024) + '\\n'); sys.stdout.flush()\n"
               if scenario == "claude-stream-flood" else "")
            + ("for _ in range(4096): print(json.dumps({'type': 'assistant', 'message': {'content': 'PRIVATE_MODEL' * 40}}))\n"
               if scenario == "claude-stream-budget" else "")
            + "for event in " + repr(stream_events * 2) + ": print(json.dumps(event), flush=True)\n"
            + ("time.sleep(30)\n" if scenario == "claude-stream-timeout" else
               "" if scenario == "claude-stream-no-output" else
               "open(" + repr(str(module.OUT_PATH)) + ", 'w').write('true')\n"),
            encoding="utf-8",
        )
    elif scenario == "silent-success":
        copilot.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    elif scenario in ("claude-crash-after-output", "claude-startup-crash"):
        copilot.write_text(
            "#!/usr/bin/python3\nimport os, resource, signal\n"
            "resource.setrlimit(resource.RLIMIT_CORE, (0, 0))\n"
            + ("print('protected engine output', flush=True)\n"
               if scenario == "claude-crash-after-output" else "")
            + "os.kill(os.getpid(), signal.SIGABRT)\n",
            encoding="utf-8",
        )
    elif scenario == "stdout-only":
        copilot.write_text("#!/bin/sh\nprintf '%s\\n' true\n", encoding="utf-8")
    elif scenario == "shell-launch-failed":
        copilot.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' 'bwrap: Failed to make / slave: Operation not permitted' >&2\n"
            "printf '%s\\n' true\n"
            "exit 0\n",
            encoding="utf-8",
        )
    else:
        copilot.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' \"$@\" > '" + str(root / "copilot-args") + "'\n"
            "env > '" + str(root / "engine-env") + "'\n"
            "pwd > '" + str(root / "engine-cwd") + "'\n"
            "printf '%s\\n' 'protected conversational output'\n"
            "printf '%s' true > '" + str(module.OUT_PATH) + "'\n"
            "printf '%s\\n' 'Authorization: Bearer " + os.environ["TEST_API_TOKEN"] + "' >&2\n"
            + ("printf '%s\\n' \"$OPENAI_API_KEY$ANTHROPIC_AUTH_TOKEN\" >&2\n"
               if scenario == "provider-debug" else ""),
            encoding="utf-8",
        )
    copilot.chmod(0o644 if scenario == "non-executable-copilot" else 0o755)

if scenario == "installed-gh":
    gh = root / "gh"
    gh.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    gh.chmod(0o755)

if scenario == "missing-seed":
    module.SEED_DIR.rmdir()

if scenario == "launch-oserror":
    def fail_launch(*args, **kwargs):
        log_dir = module.AGENT_DIR / "copilot-logs"
        log_dir.mkdir(exist_ok=True)
        (log_dir / "launch.log").write_text(
            "Proxy-Authorization: Bearer " + os.environ["TEST_API_TOKEN"],
            encoding="utf-8",
        )
        raise FileNotFoundError(
            errno.ENOENT,
            "unsafe detail " + os.environ["PRIVATE_PATH"],
            os.environ["PRIVATE_PATH"],
        )
    module.subprocess.Popen = fail_launch

if "PROBE_MARKER" in os.environ:
    module.STORAGE_PROBE_PATH.write_text(os.environ["PROBE_MARKER"], encoding="utf-8")
if scenario == "probe-marker-symlink":
    module.STORAGE_PROBE_PATH.symlink_to(module.TASK_PATH)
if scenario == "probe-marker-directory":
    module.STORAGE_PROBE_PATH.mkdir()
exit_code = module.main()
transcript = module.SESSION_LOG_PATH.read_text(encoding="utf-8")
print(json.dumps({
    "exitCode": exit_code,
    "transcript": transcript,
    "transcriptBytes": len(transcript.encode("utf-8")),
    "output": module.OUT_PATH.read_text(encoding="utf-8", errors="replace")
        if module.OUT_PATH.is_file() else "",
    "arguments": (root / "copilot-args").read_text(encoding="utf-8")
        if (root / "copilot-args").exists() else "",
    "environment": (root / "engine-env").read_text(encoding="utf-8")
        if (root / "engine-env").exists() else "",
    "cwd": (root / "engine-cwd").read_text(encoding="utf-8").strip()
        if (root / "engine-cwd").exists() else "",
}))
`;

interface HarnessResult {
  exitCode: number;
  transcript: string;
  transcriptBytes: number;
  output: string;
  arguments: string;
  environment: string;
  cwd: string;
}

export function runHarness(scenario: string, extraEnv: Record<string, string> = {}): HarnessResult {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-entrypoint-'));
  try {
    const result = spawnSync('python3', ['-c', harness], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        ENTRYPOINT: entrypoint,
        HARNESS_ROOT: root,
        SCENARIO: scenario,
        PRIVATE_TASK: 'private prompt sentinel',
        PRIVATE_PATH: '/private/repository/secret-path',
        TEST_API_TOKEN: 'test-secret-token-value',
        TEST_GITHUB_AGENT_ID: 'enclaveAgentId0123456789abcdef012345',
        TEST_PATH: `${root}:/usr/bin:/bin`,
        AWF_ENCLAVE_AGENT_ENGINE: 'copilot',
        AWF_ENCLAVE_AGENT_MAX_OUTPUT_BYTES: '1024',
        AWF_ENCLAVE_AGENT_DEADLINE_SECONDS: scenario === 'timeout' ? '1' : '30',
        AWF_ENCLAVE_AGENT_MODEL: 'test-model',
        ...(scenario === 'model-limits' ? {
          AWF_ENCLAVE_AGENT_MAX_MODEL_REQUESTS: '3',
          AWF_ENCLAVE_AGENT_MAX_MODEL_TOKENS: '10000',
        } : {}),
        ...(scenario === 'github-config' ? {
          AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true',
          AWF_ENCLAVE_AGENT_GITHUB_PROFILE: 'issues-read-v1',
          AWF_ENCLAVE_AGENT_GITHUB_MCP_URL: 'http://172.31.0.40:8080/mcp/github',
        } : {}),
        ...extraEnv,
      },
    });
    if (result.status !== 0) {
      throw new Error(`Python harness failed: ${result.stderr}`);
    }
    return JSON.parse(result.stdout) as HarnessResult;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function events(result: HarnessResult): Array<Record<string, unknown>> {
  return result.transcript.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export const providerEnv = (engine: string): Record<string, string> => ({
  AWF_ENCLAVE_AGENT_ENGINE: engine,
  AWF_ENCLAVE_AGENT_API_ENDPOINT: `http://172.31.0.30:${engine === 'codex' ? 10000 : 10001}`,
  ...(engine === 'codex' ? {
    OPENAI_API_KEY: 'model-budget-capability-sentinel',
  } : {
    ANTHROPIC_API_KEY: '******',
    ANTHROPIC_AUTH_TOKEN: 'model-budget-capability-sentinel',
  }),
});
