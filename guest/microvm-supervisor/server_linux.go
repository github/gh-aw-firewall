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
	failed := make(chan error, 1)
	go func() { failed <- relayServer(listener, c.Port) }()
	select {
	case err := <-done:
		return err
	case err := <-failed:
		return err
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
	case "INT":
		return syscall.SIGINT
	case "QUIT":
		return syscall.SIGQUIT
	case "HUP":
		return syscall.SIGHUP
	case "USR1":
		return syscall.SIGUSR1
	case "USR2":
		return syscall.SIGUSR2
	case "KILL":
		return syscall.SIGKILL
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
				bridgeServer(client, upstream.(*net.TCPConn))
			}()
		default:
			client.Close()
		}
	}
}

func bridgeServer(client *os.File, upstream *net.TCPConn) {
	// A request EOF is not cancellation: the response can arrive afterward.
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
	}
	<-sent
}
