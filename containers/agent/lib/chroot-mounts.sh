#!/bin/bash
# Chroot mount and prerequisite helpers sourced by entrypoint.sh.

mount_host_procfs() {
  # Mount a container-scoped procfs at /host/proc
  # This provides dynamic /proc/self/exe resolution (required by .NET CLR, JVM, and other
  # runtimes that read /proc/self/exe to find themselves). A static bind mount of /proc/self
  # always resolves to the parent shell's exe, causing runtime failures.
  # Security: This procfs is container-scoped (only shows container processes, not host).
  # SYS_ADMIN capability (required for mount) is dropped before user code runs.
  # SECURITY: hidepid=2 prevents awfuser from reading other processes' /proc/[pid]/environ,
  # which is critical because PID 1 (entrypoint) may briefly hold auth tokens before
  # unset_sensitive_tokens() clears them. Without hidepid=2, the agent could race to read
  # /proc/1/environ and extract credentials. Also blocks access via /dev/fd → /proc/self/fd
  # symlink traversal paths.
  mkdir -p /host/proc
  if mount -t proc -o nosuid,nodev,noexec,hidepid=2 proc /host/proc; then
    echo "[entrypoint] Mounted procfs at /host/proc (nosuid,nodev,noexec,hidepid=2)"
  else
    echo "[entrypoint][ERROR] Failed to mount procfs at /host/proc"
    echo "[entrypoint][ERROR] This is required for Java, .NET, and other runtimes that read /proc/self/exe"
    echo "[entrypoint][ERROR] Ensure the container has SYS_ADMIN capability (it will be dropped before user code runs)"
    exit 1
  fi
}

mount_host_cgroupfs() {
  # Bind-mount the container's own (real, pre-chroot) cgroup subtree at /host/sys/fs/cgroup,
  # read-only, so pids.max/pids.current (and other cgroup limits) are visible to tools
  # running inside the chroot.
  #
  # Without this, /host/sys/fs/cgroup only shows whatever the host's read-only bind mount of
  # /sys exposes (from the "system" mount policy), which is the host's raw cgroupfs view, not
  # the container's own delegated cgroup. That view is typically unreadable/misleading from
  # inside an unprivileged container, so tools like the JVM can't discover the real pids
  # ceiling and size thread pools accordingly, leading to confusing
  # "unable to create native thread" / "Cannot create worker GC thread" failures instead of a
  # clear signal that the process ceiling was hit. See: --pids-limit (default 1000).
  #
  # This is best-effort: if the bind mount fails (e.g. cgroup not delegated, unsupported
  # runtime), we continue without it rather than aborting the whole command.
  mkdir -p /host/sys/fs/cgroup
  if mount --bind /sys/fs/cgroup /host/sys/fs/cgroup 2>/dev/null; then
    if mount -o remount,ro,bind /host/sys/fs/cgroup 2>/dev/null; then
      echo "[entrypoint] Bind-mounted container cgroup subtree at /host/sys/fs/cgroup (ro)"
    else
      echo "[entrypoint][WARN] Could not remount /host/sys/fs/cgroup read-only; removing mount"
      if umount /host/sys/fs/cgroup 2>/dev/null; then
        echo "[entrypoint][WARN] pids.max/pids.current will not be visible inside the sandbox"
      else
        echo "[entrypoint][ERROR] Could not remove writable cgroup mount; refusing to start sandbox command"
        exit 1
      fi
    fi
  else
    echo "[entrypoint][WARN] Could not bind-mount cgroup subtree at /host/sys/fs/cgroup"
    echo "[entrypoint][WARN] pids.max/pids.current will not be visible inside the sandbox"
  fi
}

check_chroot_prereqs() {
  # Verify prerequisites for chroot execution: glibc-based host, capsh, and bash.
  # Each check fails fast with exit 1 on failure.

  # Chroot mode currently requires a glibc-based host userspace.
  # Alpine/musl hosts do not provide a compatible capsh/bash toolchain.
  if [ -f /host/etc/alpine-release ] || \
     compgen -G '/host/lib/ld-musl-*.so.1' >/dev/null || \
     compgen -G '/host/usr/lib/ld-musl-*.so.1' >/dev/null; then
    echo "[entrypoint][ERROR] AWF chroot mode requires a glibc-based daemon host (Ubuntu/Debian/RHEL-family)."
    echo "[entrypoint][ERROR] Detected Alpine/musl host filesystem under /host."
    echo "[entrypoint][ERROR] Alpine/musl daemon hosts are not currently supported in chroot mode."
    exit 1
  fi

  # Verify capsh is available on the host (required for privilege drop)
  # Use -x file tests instead of command -v to avoid /dev/null redirects
  # (gVisor mounts /dev read-only inside chroots, breaking >/dev/null)
  if ! chroot /host /bin/sh -c '[ -x /usr/sbin/capsh ] || [ -x /usr/bin/capsh ]'; then
    echo "[entrypoint][ERROR] capsh not found on host system"
    echo "[entrypoint][ERROR] Install capsh (Debian/Ubuntu: libcap2-bin; RHEL/Fedora: libcap)"
    exit 1
  fi

  # Verify bash is available on the host (required by chroot execution chain)
  if ! chroot /host /bin/sh -c '[ -x /bin/bash ]'; then
    echo "[entrypoint][ERROR] /bin/bash not found on host system"
    echo "[entrypoint][ERROR] AWF chroot mode requires bash on the daemon host"
    exit 1
  fi
}
