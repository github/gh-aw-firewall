package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func runServer() error {
	if err := os.WriteFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", []byte("0"), 0644); err != nil {
		return fmt.Errorf("allow unprivileged server ports: %w", err)
	}
	disk, err := os.Open(serverDisk)
	if err != nil {
		return err
	}
	defer disk.Close()
	c, err := readServerConfig(disk)
	if err != nil {
		return err
	}
	ip, err := ipCommand()
	if err != nil {
		return err
	}
	if err := exec.Command(ip, "link", "set", "dev", "lo", "up").Run(); err != nil {
		return fmt.Errorf("bring up loopback: %w", err)
	}
	if err := exec.Command(ip, "address", "replace", "127.0.0.1/8", "dev", "lo").Run(); err != nil {
		return fmt.Errorf("configure loopback: %w", err)
	}
	if err := mountServerRoot(disk, c); err != nil {
		return err
	}
	listener, err := listenVsock(5001)
	if err != nil {
		return err
	}
	defer listener.Close()
	shutdownListener, err := listenVsock(5002)
	if err != nil {
		return err
	}
	defer shutdownListener.Close()
	var proxyListener *net.TCPListener
	if c.ProxyPort != 0 && c.HostProxyVsockPort != 0 {
		proxyListener, err = net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(c.ProxyPort)})
		if err != nil {
			return fmt.Errorf("listen on browser proxy port: %w", err)
		}
		defer proxyListener.Close()
	}
	stops := make(chan os.Signal, 1)
	signal.Notify(stops, syscall.SIGTERM, syscall.SIGINT, syscall.SIGPWR)
	defer signal.Stop(stops)
	cmd := exec.Command("/proc/self/exe", "--awf-server-exec")
	cmd.Env = []string{}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	defer cmd.Process.Release()
	done := make(chan error, 1)
	go func() { done <- reapServer(cmd.Process.Pid) }()
	failed := make(chan error, 2)
	go func() { failed <- relayServer(listener, c.Port) }()
	if proxyListener != nil {
		go func() { failed <- relayBrowserProxy(proxyListener, c.HostProxyVsockPort, dialHostVsock) }()
	}
	shutdowns := make(chan *os.File, 1)
	go func() {
		for {
			connection, err := shutdownListener.Accept()
			if err != nil {
				return
			}
			var command [9]byte
			if _, err := io.ReadFull(connection, command[:]); err == nil && string(command[:]) == "SHUTDOWN\n" {
				shutdowns <- connection
				return
			}
			connection.Close()
		}
	}()
	select {
	case err := <-done:
		return err
	case err := <-failed:
		return err
	case connection := <-shutdowns:
		defer connection.Close()
		syscall.Kill(-cmd.Process.Pid, serverStopSignal(c.StopSignal))
		select {
		case err := <-done:
			_, _ = connection.Write([]byte("OK\n"))
			return err
		case <-time.After(cancelGrace):
			syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			err := <-done
			_, _ = connection.Write([]byte("OK\n"))
			return err
		}
	case <-stops:
		syscall.Kill(-cmd.Process.Pid, serverStopSignal(c.StopSignal))
	}
	select {
	case err := <-done:
		return err
	case <-time.After(cancelGrace):
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		return <-done
	}
}

func serverStopSignal(value string) syscall.Signal {
	if n, err := strconv.Atoi(value); err == nil && n > 0 && n <= 64 {
		return syscall.Signal(n)
	}
	switch strings.TrimPrefix(strings.ToUpper(value), "SIG") {
	case "ABRT":
		return syscall.SIGABRT
	case "ALRM":
		return syscall.SIGALRM
	case "BUS":
		return syscall.SIGBUS
	case "CHLD", "CLD":
		return syscall.SIGCHLD
	case "CONT":
		return syscall.SIGCONT
	case "FPE":
		return syscall.SIGFPE
	case "ILL":
		return syscall.SIGILL
	case "INT":
		return syscall.SIGINT
	case "IO":
		return syscall.SIGIO
	case "PIPE":
		return syscall.SIGPIPE
	case "POLL":
		return syscall.SIGPOLL
	case "PROF":
		return syscall.SIGPROF
	case "PWR":
		return syscall.SIGPWR
	case "QUIT":
		return syscall.SIGQUIT
	case "SEGV":
		return syscall.SIGSEGV
	case "STKFLT":
		return syscall.SIGSTKFLT
	case "STOP":
		return syscall.SIGSTOP
	case "SYS":
		return syscall.SIGSYS
	case "TRAP":
		return syscall.SIGTRAP
	case "TSTP":
		return syscall.SIGTSTP
	case "TTIN":
		return syscall.SIGTTIN
	case "TTOU":
		return syscall.SIGTTOU
	case "URG":
		return syscall.SIGURG
	case "HUP":
		return syscall.SIGHUP
	case "USR1":
		return syscall.SIGUSR1
	case "USR2":
		return syscall.SIGUSR2
	case "VTALRM":
		return syscall.SIGVTALRM
	case "KILL":
		return syscall.SIGKILL
	case "WINCH":
		return syscall.SIGWINCH
	case "XCPU":
		return syscall.SIGXCPU
	case "XFSZ":
		return syscall.SIGXFSZ
	default:
		return syscall.SIGTERM
	}
}

// PID 1 also owns orphaned workers. No other waiter runs after cmd.Start.
func reapServer(mainPID int) error {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, 0, nil)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		if pid == mainPID {
			if status.ExitStatus() != 0 {
				return errors.New("server process failed")
			}
			return nil
		}
	}
}

func relayServer(listener *vsockListener, port uint16) error {
	address := fmt.Sprintf("127.0.0.1:%d", port)
	slots := make(chan struct{}, 32)
	for {
		client, err := listener.Accept()
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		timeout, err := readServerDeadline(client)
		if err != nil {
			client.Close()
			continue
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots }()
				defer client.Close()
				upstream, err := net.DialTimeout("tcp4", address, 2*time.Second)
				if err != nil {
					return
				}
				defer upstream.Close()
				bridgeServer(client, upstream.(*net.TCPConn), timeout)
			}()
		default:
			client.Close()
		}
	}
}

func readServerDeadline(client *os.File) (time.Duration, error) {
	var line strings.Builder
	var one [1]byte
	for line.Len() < 32 {
		if _, err := client.Read(one[:]); err != nil {
			return 0, err
		}
		if one[0] == '\n' {
			fields := strings.Fields(line.String())
			if len(fields) != 2 || fields[0] != "AWF/1" {
				return 0, errors.New("invalid server request deadline")
			}
			milliseconds, err := strconv.ParseInt(fields[1], 10, 32)
			if err != nil || milliseconds < 1 || milliseconds > 24*60*60*1000 {
				return 0, errors.New("invalid server request deadline")
			}
			return time.Duration(milliseconds) * time.Millisecond, nil
		}
		line.WriteByte(one[0])
	}
	return 0, errors.New("oversized server request deadline")
}

func bridgeServer(client *os.File, upstream *net.TCPConn, timeout time.Duration) {
	// A request EOF is not cancellation: the response can arrive afterward.
	timer := time.AfterFunc(timeout, func() {
		client.Close()
		upstream.Close()
	})
	defer timer.Stop()
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		if _, err := io.Copy(upstream, client); err != nil {
			upstream.Close()
			return
		}
		upstream.CloseWrite()
	}()
	if _, err := io.Copy(client, upstream); err != nil {
		syscall.Shutdown(int(client.Fd()), syscall.SHUT_RDWR)
	} else {
		syscall.Shutdown(int(client.Fd()), syscall.SHUT_WR)
		syscall.Shutdown(int(client.Fd()), syscall.SHUT_RD)
	}
	<-sent
}

// relayBrowserProxy accepts guest-local HTTP proxy connections on 127.0.0.1
// and forwards each stream over AF_VSOCK to the host's trusted forward proxy.
// Guest processes cannot open AF_VSOCK directly (blocked by seccomp), so every
// outbound request from Chromium passes exclusively through PID 1 -> host vsock.
func relayBrowserProxy(
	listener *net.TCPListener,
	hostVsockPort uint32,
	dial func(uint32) (*os.File, error),
) error {
	slots := make(chan struct{}, 64)
	for {
		client, err := listener.AcceptTCP()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots }()
				defer client.Close()
				upstream, err := dial(hostVsockPort)
				if err != nil {
					return
				}
				defer upstream.Close()
				bridgeProxy(client, upstream)
			}()
		default:
			client.Close()
		}
	}
}

func bridgeProxy(client *net.TCPConn, upstream *os.File) {
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		if _, err := io.Copy(upstream, client); err != nil {
			syscall.Shutdown(int(upstream.Fd()), syscall.SHUT_RDWR)
			return
		}
		syscall.Shutdown(int(upstream.Fd()), syscall.SHUT_WR)
	}()
	if _, err := io.Copy(client, upstream); err != nil {
		client.Close()
		syscall.Shutdown(int(upstream.Fd()), syscall.SHUT_RDWR)
	} else {
		client.CloseWrite()
		client.CloseRead()
		syscall.Shutdown(int(upstream.Fd()), syscall.SHUT_RDWR)
	}
	<-sent
}
