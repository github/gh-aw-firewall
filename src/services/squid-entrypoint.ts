import { SNI_GUARD_CERT_PATH, SNI_GUARD_KEY_PATH } from '../squid/ssl-bump';

const SQUID_PROXY_USER = 'proxy';
export const SQUID_CA_KEY_SOURCE = '/var/run/squid/awf-ca-source.pem';
export const SQUID_CA_KEY_DIR = '/var/run/squid/awf-ssl';
export const SQUID_CA_KEY_PATH = `${SQUID_CA_KEY_DIR}/ca-key.pem`;

// The entrypoint runs a chown preflight as root to repair the bind-mount
// source ownership on split runner/Docker daemon filesystems (e.g. ARC + DinD).
// The wrapper chowns /workDir/squid-logs to UID 13:13 in config-writer.ts,
// but only against the runner's view of the filesystem. On DinD the daemon's
// view of that path starts empty and Docker auto-creates it as root-owned,
// overriding the Dockerfile-baked /var/log/squid (proxy-owned) inside the
// container. Squid (UID 13) then exits 1 when it tries to open access.log.
// On shared-filesystem runners this is a no-op because the dir is already 13:13.
//
// The chown is tolerant: if chown fails (e.g. root-squash NFS, or the dir is
// already owned by the proxy user on a FS that denies root chown), we fall
// back to chmod 0777 — the same strategy as config-writer.ts — so the
// container does not exit when the directory is already writable.
// The chown is non-recursive (no -R): it repairs the bind-mount dir's own
// ownership plus AWF's known top-level Squid log files, not its (potentially
// large) contents. Existing log files can be left behind when topology mode
// starts Squid once to create the internal network and Compose then recreates
// Squid after patching topology peer host entries.
//
// Use $$ to escape $ for Docker Compose variable interpolation.
// Docker Compose interprets $VAR as variable substitution in YAML values;
// $$ produces a literal $ that the shell inside the container will expand.
export function buildSquidChownPreflight(logFiles: readonly string[]): string {
  const squidLogFiles = logFiles.join(' ');
  const logFilePreflight =
    `; for f in ${squidLogFiles}; do ` +
    `if [ -L "$$f" ] || [ -e "$$f" ]; then chown -h ${SQUID_PROXY_USER}:${SQUID_PROXY_USER} "$$f" 2>/dev/null || true; fi; ` +
    `done`;
  return `chown ${SQUID_PROXY_USER}:${SQUID_PROXY_USER} /var/log/squid 2>/dev/null || chmod 0777 /var/log/squid` +
    logFilePreflight +
    `; if [ -d /var/spool/squid_ssl_db ]; then chown ${SQUID_PROXY_USER}:${SQUID_PROXY_USER} /var/spool/squid_ssl_db 2>/dev/null || chmod 0777 /var/spool/squid_ssl_db; ` +
    `for f in /var/spool/squid_ssl_db/certs /var/spool/squid_ssl_db/index.txt /var/spool/squid_ssl_db/size; do ` +
    `if [ -L "$$f" ] || [ -e "$$f" ]; then chown -h ${SQUID_PROXY_USER}:${SQUID_PROXY_USER} "$$f" || exit 1; fi; done; fi`;
}

// Drop to the proxy user before the image's entrypoint script runs (which
// does the IPv6 strip and execs squid as the proxy user). su is used instead
// of runuser/gosu because the squid base image is plain ubuntu; su is in
// util-linux and present without any extra install.
export function buildSquidDropToProxy(): string {
  return `exec su -s /bin/bash ${SQUID_PROXY_USER} -c`;
}

export function buildSquidSniGuardInit(): string {
  return `if grep -Fq "cert=${SNI_GUARD_CERT_PATH}" /etc/squid/squid.conf; then ` +
    `echo "[squid-entrypoint] Generating ephemeral TLS SNI guard certificate"; ` +
    `(umask 077; openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 ` +
    `-subj "/CN=awf-sni-guard.invalid" -keyout ${SNI_GUARD_KEY_PATH} ` +
    `-out ${SNI_GUARD_CERT_PATH} >/dev/null 2>&1); fi`;
}

export function buildSquidCaKeyInit(): string {
  return `install -m 600 -o ${SQUID_PROXY_USER} -g ${SQUID_PROXY_USER} ${SQUID_CA_KEY_SOURCE} ${SQUID_CA_KEY_PATH}`;
}

export function buildSquidEntrypoint(logFiles: readonly string[], injectConfig: boolean, sslBump = false): string {
  const chownPreflight = buildSquidChownPreflight(logFiles);
  const dropToProxy = buildSquidDropToProxy();
  const stageCaKey = sslBump
    ? ` && ${buildSquidCaKeyInit()}`
    : '';
  // Docker restarts reuse the writable layer and can assign Squid its old PID.
  const startSquid = 'rm -f /var/run/squid/squid.pid && exec /usr/local/bin/entrypoint.sh';

  if (injectConfig) {
    // Decode the config after dropping privileges so squid.conf is proxy-owned
    // and the image entrypoint's later sed -i succeeds.
    return `${chownPreflight}${stageCaKey} && ${dropToProxy} 'echo "$$AWF_SQUID_CONFIG_B64" | base64 -d > /etc/squid/squid.conf && ${buildSquidSniGuardInit()} && ${startSquid}'`;
  }

  // No config injection — just chown + drop + run the image entrypoint.
  return `${chownPreflight}${stageCaKey} && ${dropToProxy} '${startSquid}'`;
}
