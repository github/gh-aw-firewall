//go:build linux

package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	afVsock                = 40
	vmaddrCIDHost          = 2
	vmaddrCIDAny           = ^uint32(0)
	cancelGrace            = 2 * time.Second
	maxTimeoutMS           = int64(24 * 60 * 60 * 1000)
	enclaveAgentEntrypoint = "/usr/local/bin/run-enclave-agent"
)

func runEnclaveExec(args []string) error {
	if len(args) < 3 {
		return fmt.Errorf("invalid enclave execution trampoline arguments")
	}
	profile, err := enclaveResourceProfileForRole(args[0])
	if err != nil {
		return err
	}
	uid, gid := int(profile.uid), int(profile.gid)
	validateCapabilities := validateEnclaveCapabilities
	if args[0] == "agent" && args[1] == enclaveAgentEntrypoint && len(args) == 3 {
		uid, gid = 0, 0
		validateCapabilities = validateEnclaveSupervisorCapabilities
		if err := os.Setenv("AWF_ENCLAVE_AGENT_GUEST_SUPERVISOR", "true"); err != nil {
			return err
		}
		if err := os.Setenv("AWF_ENCLAVE_AGENT_UID", fmt.Sprint(profile.uid)); err != nil {
			return err
		}
		if err := os.Setenv("AWF_ENCLAVE_AGENT_GID", fmt.Sprint(profile.gid)); err != nil {
			return err
		}
	}
	if os.Getuid() != uid || os.Geteuid() != uid || os.Getgid() != gid || os.Getegid() != gid {
		return fmt.Errorf("enclave process identity verification failed")
	}
	groups, err := os.Getgroups()
	if err != nil {
		return fmt.Errorf("verify enclave supplementary groups: %w", err)
	}
	if len(groups) != 0 {
		return fmt.Errorf("enclave process has supplementary groups")
	}
	if err := setNoNewPrivilegesAllThreads(); err != nil {
		return fmt.Errorf("set enclave process no_new_privs: %w", err)
	}
	if err := verifyEnclaveThreads("/proc/self/task", validateCapabilities); err != nil {
		return err
	}
	if err := verifyEnclaveRlimits(profile); err != nil {
		return err
	}
	return syscall.Exec(args[1], args[2:], os.Environ())
}

type sockaddrVM struct {
	Family   uint16
	Reserved uint16
	Port     uint32
	CID      uint32
	Zero     [4]byte
}

type vsockListener struct{ fd int }

func listenVsock(port uint32) (*vsockListener, error) {
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	address := sockaddrVM{Family: afVsock, Port: port, CID: vmaddrCIDAny}
	if _, _, errno := syscall.Syscall(syscall.SYS_BIND, uintptr(fd), uintptr(unsafe.Pointer(&address)), unsafe.Sizeof(address)); errno != 0 {
		syscall.Close(fd)
		return nil, errno
	}
	if err := syscall.Listen(fd, 16); err != nil {
		syscall.Close(fd)
		return nil, err
	}
	return &vsockListener{fd: fd}, nil
}

func (l *vsockListener) Accept() (*os.File, error) {
	var address sockaddrVM
	length := uint32(unsafe.Sizeof(address))
	fd, _, errno := syscall.Syscall6(syscall.SYS_ACCEPT4, uintptr(l.fd), uintptr(unsafe.Pointer(&address)), uintptr(unsafe.Pointer(&length)), syscall.SOCK_CLOEXEC, 0, 0)
	if errno != 0 {
		return nil, errno
	}
	return os.NewFile(fd, "vsock-client"), nil
}

func (l *vsockListener) Close() error { return syscall.Close(l.fd) }

func dialHostVsock(port uint32) (*os.File, error) {
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	address := sockaddrVM{Family: afVsock, Port: port, CID: vmaddrCIDHost}
	if _, _, errno := syscall.Syscall(syscall.SYS_CONNECT, uintptr(fd), uintptr(unsafe.Pointer(&address)), unsafe.Sizeof(address)); errno != 0 {
		syscall.Close(fd)
		return nil, errno
	}
	return os.NewFile(uintptr(fd), "vsock-host"), nil
}

func runSupervisor() error {
	if os.Getpid() == 1 {
		if err := mountProc(); err != nil {
			return err
		}
	}
	cmdline, err := os.ReadFile("/proc/cmdline")
	if err != nil {
		return fmt.Errorf("read kernel command line: %w", err)
	}
	if os.Getpid() == 1 {
		fields := strings.Fields(string(cmdline))
		if slices.Contains(fields, "awf.server=1") || slices.Contains(fields, "awf.browser=1") {
			defer syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
			if err := runServer(); err != nil {
				fmt.Fprintf(os.Stderr, "awf server: %v\n", err)
				return err
			}
			return nil
		}
		if err := mountDevpts(); err != nil {
			return err
		}
	}
	return runSupervisorWithCmdline(string(cmdline), listenVsock)
}

func runSupervisorWithCmdline(cmdline string, listen func(uint32) (*vsockListener, error)) error {
	config, err := parseBootConfig(cmdline)
	if err != nil {
		return err
	}
	if config.EnclaveRole != "" {
		runtime.LockOSThread()
	}
	if err := mountConfiguredFilesystems(config); err != nil {
		return err
	}
	if config.EnclaveRole != "" {
		profile, err := enclaveResourceProfileForRole(config.EnclaveRole)
		if err != nil {
			return err
		}
		if err := mountEnclaveTmpfs(profile); err != nil {
			return err
		}
		if config.EnclaveRole == "agent" {
			if err := mountEnclaveAgentRuntime(config); err != nil {
				return err
			}
		}
		if err := mountEnclaveCompatibilityPaths(config.EnclaveRole); err != nil {
			return err
		}
		if err := applyEnclaveRlimits(profile); err != nil {
			return err
		}
	}
	if err := configureNetwork(config); err != nil {
		return err
	}
	if config.EnclaveRole != "" {
		if err := dropEnclaveSupervisorPrivileges(); err != nil {
			return err
		}
	}
	listener, err := listen(config.VsockPort)
	if err != nil {
		return fmt.Errorf("listen on vsock: %w", err)
	}
	defer listener.Close()
	for {
		connection, err := listener.Accept()
		if err != nil {
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			return err
		}
		shutdown := serveClient(connection, config)
		connection.Close()
		if shutdown {
			return shutdownGuest(config)
		}
	}
}

func mountProc() error {
	if err := os.MkdirAll("/proc", 0555); err != nil {
		return fmt.Errorf("create proc mount: %w", err)
	}
	if err := syscall.Mount("proc", "/proc", "proc", 0, ""); err != nil && !errors.Is(err, syscall.EBUSY) {
		return fmt.Errorf("mount proc: %w", err)
	}
	return nil
}

func devptsMountArgs() (source, target, fstype string, flags uintptr, data string) {
	return "devpts", "/dev/pts", "devpts",
		syscall.MS_NOSUID | syscall.MS_NOEXEC,
		"gid=5,mode=0620,ptmxmode=0666"
}

func mountDevpts() error {
	_, target, _, _, _ := devptsMountArgs()
	if err := os.MkdirAll(target, 0755); err != nil {
		return fmt.Errorf("create devpts mount: %w", err)
	}
	source, target, fstype, flags, data := devptsMountArgs()
	if err := syscall.Mount(source, target, fstype, flags, data); err != nil && !errors.Is(err, syscall.EBUSY) {
		return fmt.Errorf("mount devpts: %w", err)
	}
	return nil
}

// syncFilesystems is a package-level indirection over syscall.Sync so the
// shutdown request handler's ordering (sync happens-before acknowledging
// the request to the host) can be verified in a unit test without
// depending on real kernel state.
var syncFilesystems = syscall.Sync
var mountFilesystem = syscall.Mount
var unmountFilesystem = syscall.Unmount

func shutdownGuest(config bootConfig) error {
	syncFilesystems()
	if err := unmountConfiguredFilesystems(config); err != nil {
		return err
	}
	if err := syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF); err != nil {
		return fmt.Errorf("power off guest: %w", err)
	}
	return nil
}

func mountConfiguredFilesystems(config bootConfig) error {
	mounted := make([]string, 0, len(config.VirtiofsMounts)+1)
	if config.WorkspaceDevice != "" {
		if err := mountWorkspace(config); err != nil {
			return err
		}
		mounted = append(mounted, config.WorkspaceMount)
	}
	for _, mount := range config.VirtiofsMounts {
		if err := os.MkdirAll(mount.Target, 0755); err != nil {
			unmountTargets(mounted)
			return fmt.Errorf("create virtiofs mount target %q: %w", mount.Tag, err)
		}
		source, target, fstype, flags := virtiofsMountArgs(mount)
		if err := mountFilesystem(source, target, fstype, flags, ""); err != nil {
			unmountTargets(mounted)
			return fmt.Errorf("mount virtiofs %q: %w", mount.Tag, err)
		}
		mounted = append(mounted, mount.Target)
	}
	return nil
}

func unmountConfiguredFilesystems(config bootConfig) error {
	targets := make([]string, 0, len(config.VirtiofsMounts)+1)
	if config.WorkspaceDevice != "" {
		targets = append(targets, config.WorkspaceMount)
	}
	for _, mount := range config.VirtiofsMounts {
		targets = append(targets, mount.Target)
	}
	if config.EnclaveRole == "agent" {
		targets = append(targets, enclaveAgentRuntimeTarget)
	}
	if config.EnclaveRole != "" {
		targets = append(targets, enclaveCompatibilityTarget)
	}
	return unmountTargets(targets)
}

func unmountTargets(targets []string) error {
	var firstError error
	for index := len(targets) - 1; index >= 0; index-- {
		if err := unmountFilesystem(targets[index], 0); err != nil {
			if firstError == nil {
				firstError = fmt.Errorf("unmount %s: %w", targets[index], err)
			}
		}
	}
	return firstError
}

func virtiofsMountArgs(mount virtiofsMount) (source, target, fstype string, flags uintptr) {
	flags = syscall.MS_NOSUID | syscall.MS_NODEV
	if mount.ReadOnly {
		flags |= syscall.MS_RDONLY
	}
	return mount.Tag, mount.Target, "virtiofs", uintptr(flags)
}

const workspaceFilesystemType = "ext4"

// workspaceMountArgs computes the syscall.Mount() arguments for the
// workspace device. Split out from mountWorkspace so it can be unit-tested
// without requiring root/CAP_SYS_ADMIN to actually perform a mount.
func workspaceMountArgs(config bootConfig) (source, target, fstype string, flags uintptr) {
	return config.WorkspaceDevice, config.WorkspaceMount, workspaceFilesystemType, 0
}

func mountWorkspace(config bootConfig) error {
	info, err := os.Stat(config.WorkspaceDevice)
	if err != nil {
		return fmt.Errorf("stat workspace device: %w", err)
	}
	if info.Mode()&os.ModeDevice == 0 || info.Mode()&os.ModeCharDevice != 0 {
		return fmt.Errorf("workspace device is not a block device")
	}
	if err := os.MkdirAll(config.WorkspaceMount, 0755); err != nil {
		return fmt.Errorf("create workspace mount: %w", err)
	}
	// The workspace image is always formatted as ext4 by
	// MicrovmWorkspaceImage (mkfs -t ext4; see src/microvm/workspace.ts),
	// matching the root filesystem's `rootfstype=ext4` kernel cmdline
	// parameter. An empty fstype string is only valid for bind/remount
	// mounts (MS_BIND/MS_REMOUNT); passing it here for a fresh mount from a
	// raw block device instead failed with ENODEV ("no such device"),
	// which made this supervisor's init process return an error and the
	// kernel panic with "Attempted to kill init!" on every single guest
	// boot. Discovered via live-KVM validation (a genuine, pre-existing
	// defect in the shared guest supervisor binary).
	source, target, fstype, flags := workspaceMountArgs(config)
	if err := mountFilesystem(source, target, fstype, flags, ""); err != nil {
		return fmt.Errorf("mount workspace: %w", err)
	}
	return nil
}

func configureNetwork(config bootConfig) error {
	if config.NoNetwork {
		return nil
	}
	ip, err := ipCommand()
	if err != nil {
		return err
	}
	env := []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}
	run := func(args ...string) error {
		command := exec.Command(ip, args...)
		command.Env = env
		if output, err := command.CombinedOutput(); err != nil {
			return fmt.Errorf("ip %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
		}
		return nil
	}
	for _, args := range networkSetupCommands(config) {
		if err := run(args...); err != nil {
			return err
		}
	}
	return nil
}

func networkSetupCommands(config bootConfig) [][]string {
	return [][]string{
		{"link", "set", "dev", "lo", "up"},
		{"address", "replace", "127.0.0.1/8", "dev", "lo"},
		{"link", "set", "dev", config.Interface, "up"},
		{"address", "replace", config.GuestIP.String() + fmt.Sprintf("/%d", config.GuestPrefix), "dev", config.Interface},
		{"route", "replace", "default", "via", config.Gateway.String(), "dev", config.Interface},
	}
}

func ipCommand() (string, error) {
	return findIPCommand([]string{"/sbin/ip", "/usr/sbin/ip", "/usr/bin/ip", "/bin/ip"})
}

func findIPCommand(paths []string) (string, error) {
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			return path, nil
		}
	}
	return "", errors.New("ip utility is required to configure guest networking")
}

type session struct {
	connection *os.File
	config     bootConfig
	writeMu    sync.Mutex
	activeMu   sync.Mutex
	active     *execution
}

type execution struct {
	requestID   string
	command     *exec.Cmd
	stdin       io.WriteCloser
	cancel      context.CancelFunc
	done        chan struct{}
	once        sync.Once
	output      sync.WaitGroup
	stdinMu     sync.Mutex
	stdinClosed bool
}

func serveClient(connection *os.File, config bootConfig) bool {
	s := &session{connection: connection, config: config}
	_ = s.send(Frame{Version: ProtocolVersion, Type: "ready", RequestID: "control", Capabilities: map[string]bool{
		"stdin": true, "tty": false, "resize": false,
	}})
	for {
		frame, err := ReadFrame(connection)
		if err != nil {
			var protocol *protocolError
			if errors.As(err, &protocol) {
				s.sendProtocolError(safeRequestID(frame.RequestID), protocol)
			}
			s.stopActive()
			return false
		}
		switch frame.Type {
		case "execute":
			if err := s.start(frame); err != nil {
				var typed typedError
				if errors.As(err, &typed) {
					s.sendError(frame.RequestID, typed.code, typed.message)
				} else {
					s.sendError(frame.RequestID, errorInvalidRequest, err.Error())
				}
			}
		case "stdin":
			s.writeStdin(frame)
		case "cancel":
			s.cancel(frame.RequestID)
		case "resize":
			s.sendError(frame.RequestID, errorTTYUnsupported, "TTY and resize are unsupported")
		case "shutdown":
			// syncFilesystems (syscall.Sync in production) must complete
			// *before* acknowledging this request: once the host receives
			// "shutting_down" it proceeds to call Cloud Hypervisor's own
			// vm.shutdown/vmm.shutdown API, which can tear the VM down
			// quickly enough to race ahead of shutdownGuest()'s own
			// sync()+unmount() below (that pair only runs *after*
			// serveClient returns to its caller). Any writes still sitting
			// in this guest's page cache -- e.g. the agent command's own
			// workspace writes, which have no reason to have called
			// fsync() themselves -- could be lost before they ever reach
			// the workspace block device, silently discarding the user's
			// own command output from the host-side copy-back. Sync is
			// safe to call unconditionally and idempotently here.
			syncFilesystems()
			_ = s.send(newFrame("shutting_down", frame.RequestID))
			s.stopActive()
			return true
		default:
			s.sendError(frame.RequestID, errorInvalidRequest, "frame is not accepted from the client")
		}
	}
}

func (s *session) send(frame Frame) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return WriteFrame(s.connection, frame)
}

func (s *session) sendError(requestID string, code errorCode, message string) {
	f := newFrame("error", safeRequestID(requestID))
	f.Code, f.Message = code, message
	_ = s.send(f)
}

func (s *session) sendProtocolError(requestID string, protocol *protocolError) {
	f := newFrame("error", requestID)
	f.Code, f.Message, f.ExpectedVersion = protocol.code, protocol.message, protocol.expectedVersion
	_ = s.send(f)
}

func safeRequestID(requestID string) string {
	if requestIDPattern.MatchString(requestID) {
		return requestID
	}
	return "control"
}

func (s *session) start(frame Frame) error {
	if frame.TTY {
		return typedError{errorTTYUnsupported, "TTY is not supported by this guest"}
	}
	if frame.TimeoutMS != nil && *frame.TimeoutMS > maxTimeoutMS {
		return fmt.Errorf("timeoutMs exceeds maximum of %d", maxTimeoutMS)
	}
	if frame.UID > int64(^uint32(0)) || frame.GID > int64(^uint32(0)) {
		return fmt.Errorf("uid and gid must fit Linux credential limits")
	}
	if s.config.EnclaveRole != "" {
		profile, err := enclaveResourceProfileForRole(s.config.EnclaveRole)
		if err != nil {
			return err
		}
		if frame.UID != int64(profile.uid) || frame.GID != int64(profile.gid) {
			return typedError{errorInvalidRequest, "enclave uid and gid must match the fixed guest identity"}
		}
	}
	workspace := s.config.WorkspaceMount
	if s.config.NoNetwork || s.config.EnclaveRole != "" {
		workspace = "/"
	}
	cwd, err := resolveCWD(workspace, frame.Cwd)
	if err != nil {
		return err
	}
	s.activeMu.Lock()
	defer s.activeMu.Unlock()
	if s.active != nil {
		return typedError{errorRequestInProgress, "another command is already running"}
	}
	ctx := context.Background()
	var cancel context.CancelFunc
	if frame.TimeoutMS != nil {
		ctx, cancel = context.WithTimeout(ctx, time.Duration(*frame.TimeoutMS)*time.Millisecond)
	} else {
		ctx, cancel = context.WithCancel(ctx)
	}
	resolvedCommand, err := resolveCommand(frame.Argv[0], frame.Env)
	if err != nil {
		cancel()
		return err
	}
	var command *exec.Cmd
	uid, gid := uint32(frame.UID), uint32(frame.GID)
	if s.config.EnclaveRole == "agent" {
		// Only the immutable trusted entrypoint may retain the supervisor identity.
		if resolvedCommand != enclaveAgentEntrypoint || len(frame.Argv) != 1 {
			cancel()
			return typedError{errorInvalidRequest, "agent enclave requires its fixed trusted entrypoint"}
		}
		uid, gid = 0, 0
	}
	if s.config.EnclaveRole != "" {
		command = exec.Command(
			"/usr/sbin/awf-supervisor",
			append([]string{"--awf-enclave-exec", s.config.EnclaveRole, resolvedCommand, frame.Argv[0]}, frame.Argv[1:]...)...,
		)
	} else {
		command = exec.Command(resolvedCommand, frame.Argv[1:]...)
	}
	command.Dir = cwd
	command.Env = environment(frame.Env)
	command.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
		Credential: &syscall.Credential{
			Uid: uid, Gid: gid, NoSetGroups: true,
		},
	}
	stdin, err := command.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		cancel()
		stdin.Close()
		return err
	}
	stderr, err := command.StderrPipe()
	if err != nil {
		cancel()
		stdin.Close()
		return err
	}
	if err := command.Start(); err != nil {
		cancel()
		stdin.Close()
		return err
	}
	execution := &execution{requestID: frame.RequestID, command: command, stdin: stdin, cancel: cancel, done: make(chan struct{})}
	s.active = execution
	execution.output.Add(2)
	go s.streamOutput(execution, "stdout", stdout)
	go s.streamOutput(execution, "stderr", stderr)
	go func() {
		select {
		case <-ctx.Done():
			s.terminate(execution)
		case <-execution.done:
		}
	}()
	go s.wait(execution, ctx)
	return nil
}

func (s *session) writeStdin(frame Frame) {
	s.activeMu.Lock()
	execution := s.active
	s.activeMu.Unlock()
	if execution == nil || execution.requestID != frame.RequestID {
		s.sendError(frame.RequestID, errorRequestNotFound, "no matching command is running")
		return
	}
	execution.stdinMu.Lock()
	defer execution.stdinMu.Unlock()
	if frame.Data != nil {
		data, _ := base64.StdEncoding.DecodeString(*frame.Data)
		if _, err := execution.stdin.Write(data); err != nil {
			s.sendError(frame.RequestID, errorInternal, "write stdin: "+err.Error())
		}
	}
	if frame.EOF != nil && *frame.EOF && !execution.stdinClosed {
		execution.stdinClosed = true
		if err := execution.stdin.Close(); err != nil {
			s.sendError(frame.RequestID, errorInternal, "close stdin: "+err.Error())
		}
	}
}

func (s *session) cancel(requestID string) {
	s.activeMu.Lock()
	execution := s.active
	s.activeMu.Unlock()
	if execution == nil || execution.requestID != requestID {
		s.sendError(requestID, errorRequestNotFound, "no matching command is running")
		return
	}
	s.terminate(execution)
}

func (s *session) stopActive() {
	s.activeMu.Lock()
	execution := s.active
	s.activeMu.Unlock()
	if execution == nil {
		return
	}
	s.terminate(execution)
	select {
	case <-execution.done:
	case <-time.After(cancelGrace + time.Second):
	}
}

func (s *session) terminate(execution *execution) {
	select {
	case <-execution.done:
		return
	default:
	}
	execution.once.Do(func() {
		execution.cancel()
		_ = syscall.Kill(-execution.command.Process.Pid, syscall.SIGTERM)
		go func() {
			select {
			case <-execution.done:
			case <-time.After(cancelGrace):
				_ = syscall.Kill(-execution.command.Process.Pid, syscall.SIGKILL)
			}
		}()
	})
}

func (s *session) wait(execution *execution, ctx context.Context) {
	execution.output.Wait()
	err := execution.command.Wait()
	execution.stdinMu.Lock()
	if !execution.stdinClosed {
		execution.stdinClosed = true
		_ = execution.stdin.Close()
	}
	execution.stdinMu.Unlock()
	terminateAndReapDescendants(execution.command.Process.Pid)
	// Prevent a just-cancelled context watcher from signalling a reaped PID.
	execution.once.Do(func() {})
	timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
	result := newFrame("result", execution.requestID)
	result.TimedOut = timedOut
	if exitError, ok := err.(*exec.ExitError); ok {
		status := exitError.Sys().(syscall.WaitStatus)
		if status.Signaled() {
			signal := signalName(status.Signal())
			result.Signal = &signal
		} else {
			code := status.ExitStatus()
			result.ExitCode = &code
		}
	} else if err == nil {
		code := 0
		result.ExitCode = &code
	} else {
		s.sendError(execution.requestID, errorInternal, "execution failed: "+err.Error())
	}
	s.activeMu.Lock()
	if s.active == execution {
		s.active = nil
	}
	s.activeMu.Unlock()
	close(execution.done)
	execution.cancel()
	if result.ExitCode != nil || result.Signal != nil {
		_ = s.send(result)
	}
}

func terminateAndReapDescendants(processGroup int) {
	_ = syscall.Kill(-processGroup, syscall.SIGTERM)
	deadline := time.Now().Add(cancelGrace)
	killed := false
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if pid > 0 {
			continue
		}
		if err != nil && !errors.Is(err, syscall.ECHILD) {
			return
		}
		if errors.Is(err, syscall.ECHILD) {
			return
		}
		if !killed && time.Now().After(deadline) {
			_ = syscall.Kill(-processGroup, syscall.SIGKILL)
			killed = true
			deadline = time.Now().Add(time.Second)
		}
		if killed && time.Now().After(deadline) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (s *session) streamOutput(execution *execution, frameType string, reader io.Reader) {
	defer execution.output.Done()
	// 48 KiB encodes to exactly 64 KiB, keeping the protocol chunk limit.
	buffer := make([]byte, 48<<10)
	for {
		count, err := reader.Read(buffer)
		if count > 0 {
			frame := newFrame(frameType, execution.requestID)
			data := base64.StdEncoding.EncodeToString(buffer[:count])
			frame.Data = &data
			_ = s.send(frame)
		}
		if err != nil {
			return
		}
	}
}

func environment(values map[string]string) []string {
	environment := make([]string, 0, len(values))
	for key, value := range values {
		environment = append(environment, key+"="+value)
	}
	return environment
}

func resolveCommand(command string, env map[string]string) (string, error) {
	if strings.Contains(command, "/") {
		if !filepath.IsAbs(command) {
			return "", errors.New("argv[0] must be absolute when it includes a path separator")
		}
		return command, nil
	}
	searchPath := env["PATH"]
	if searchPath == "" {
		searchPath = "/usr/sbin:/usr/bin:/sbin:/bin"
	}
	for _, directory := range filepath.SplitList(searchPath) {
		if directory == "" || !filepath.IsAbs(directory) {
			continue
		}
		candidate := filepath.Join(directory, command)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() || info.Mode()&0111 == 0 {
			continue
		}
		return candidate, nil
	}
	return "", fmt.Errorf("command not found in PATH: %s", command)
}

func resolveCWD(workspace, cwd string) (string, error) {
	if !filepath.IsAbs(cwd) {
		return "", errors.New("cwd must be an absolute path under the workspace mount")
	}
	resolvedWorkspace, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return "", fmt.Errorf("resolve workspace mount: %w", err)
	}
	resolvedCWD, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", fmt.Errorf("resolve cwd: %w", err)
	}
	relative, err := filepath.Rel(resolvedWorkspace, resolvedCWD)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return "", errors.New("cwd must remain under the workspace mount")
	}
	info, err := os.Stat(resolvedCWD)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("cwd is not a directory")
	}
	return resolvedCWD, nil
}

func signalName(signal syscall.Signal) string {
	if name, ok := map[syscall.Signal]string{
		syscall.SIGHUP: "SIGHUP", syscall.SIGINT: "SIGINT", syscall.SIGQUIT: "SIGQUIT",
		syscall.SIGILL: "SIGILL", syscall.SIGABRT: "SIGABRT", syscall.SIGFPE: "SIGFPE",
		syscall.SIGKILL: "SIGKILL", syscall.SIGSEGV: "SIGSEGV", syscall.SIGPIPE: "SIGPIPE",
		syscall.SIGALRM: "SIGALRM", syscall.SIGTERM: "SIGTERM", syscall.SIGUSR1: "SIGUSR1",
		syscall.SIGUSR2: "SIGUSR2", syscall.SIGCHLD: "SIGCHLD", syscall.SIGCONT: "SIGCONT",
		syscall.SIGSTOP: "SIGSTOP", syscall.SIGTSTP: "SIGTSTP", syscall.SIGTTIN: "SIGTTIN",
		syscall.SIGTTOU: "SIGTTOU",
	}[signal]; ok {
		return name
	}
	return fmt.Sprintf("SIG%d", signal)
}

type typedError struct {
	code    errorCode
	message string
}

func (e typedError) Error() string { return e.message }
