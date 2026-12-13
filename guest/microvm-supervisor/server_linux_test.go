package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestReadServerConfig(t *testing.T) {
	const prefix = `{"argv":["server"],"workingDir":"/app","port":8080,"tmpfsBytes":4096,"pidsLimit":8`
	for _, test := range []struct {
		suffix string
		valid  bool
	}{
		{`,"writablePaths":["/state/data"]}`, true},
		{`,"writablePaths":["/state/../etc"]}`, false},
		{`,"writablePaths":["/dev/mem"]}`, false},
		{`,"env":["PATH"]}`, false},
		{`,"unknown":true}`, false},
		{`} {}`, false},
	} {
		input := prefix + test.suffix
		buf := bytes.NewBuffer(binary.LittleEndian.AppendUint32(nil, uint32(len(input))))
		buf.WriteString(input + "tar")
		c, err := readServerConfig(buf)
		if test.valid != (err == nil) || test.valid && (c.Port != 8080 || buf.String() != "tar") {
			t.Errorf("unexpected config for %q: %v", input, err)
		}
	}
	for _, n := range []uint32{0, 300, 65537} {
		if _, err := readServerConfig(bytes.NewReader(binary.LittleEndian.AppendUint32(nil, n))); err == nil {
			t.Error("accepted invalid or truncated input")
		}
	}
}

func TestServerMountRejectsLinks(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	if err := prepareServerDirectory(root, "/app/data"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, root+"/app/link"); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/app/link", "/app/link/data", "/../other"} {
		if prepareServerDirectory(root, path) == nil {
			t.Fatalf("accepted %s", path)
		}
	}
	if _, err := os.Stat(outside + "/data"); !os.IsNotExist(err) {
		t.Error("created mount outside image")
	}
}

func TestServerIdentity(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(root+"/etc", 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root+"/etc/passwd", []byte("app:x:1001:1002::/:/bin/sh\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root+"/etc/group", []byte("data:x:1003:\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for user, pair := range map[string][2]int{
		"": {65534, 65534}, "0:0": {65534, 65534}, "app": {1001, 1002}, "app:data": {1001, 1003},
		"1001": {1001, 1002}, "123:456": {123, 456}, "123": {123, 123},
	} {
		uid, gid, err := serverIdentity(root, user)
		if err != nil || uid != pair[0] || gid != pair[1] {
			t.Errorf("%q got %d:%d %v", user, uid, gid, err)
		}
	}
	if _, _, err := serverIdentity(root, "missing"); err == nil {
		t.Error("accepted unknown user")
	}
}

func TestServerEnvironmentRetainsDefaultPath(t *testing.T) {
	environment, search := serverEnvironment([]string{"TITLE=service"})
	if search != "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" ||
		!strings.Contains(strings.Join(environment, "\n"), "PATH="+search) {
		t.Fatalf("default PATH missing: %q %q", search, environment)
	}
	environment, search = serverEnvironment([]string{"PATH=/custom/bin", "TITLE=service"})
	if search != "/custom/bin" || strings.Join(environment, "\n") != "PATH=/custom/bin\nTITLE=service" {
		t.Fatalf("explicit PATH changed: %q %q", search, environment)
	}
}

func TestServerStopSignal(t *testing.T) {
	for value, want := range map[string]syscall.Signal{
		"SIGTERM": syscall.SIGTERM, "USR1": syscall.SIGUSR1, "SIGABRT": syscall.SIGABRT,
		"30": syscall.Signal(30), "invalid": syscall.SIGTERM,
	} {
		if got := serverStopSignal(value); got != want {
			t.Errorf("serverStopSignal(%q) = %v, want %v", value, got, want)
		}
	}
}

func TestServerBridgeHalfClose(t *testing.T) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	host := os.NewFile(uintptr(fds[0]), "host")
	client := os.NewFile(uintptr(fds[1]), "client")
	defer host.Close()
	defer client.Close()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	upstream, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	server, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	server.SetDeadline(time.Now().Add(3 * time.Second))
	done := make(chan struct{})
	go func() { bridgeServer(client, upstream, time.Second); close(done) }()
	if _, err := host.WriteString("request"); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Shutdown(fds[0], syscall.SHUT_WR); err != nil {
		t.Fatal(err)
	}
	if body, err := io.ReadAll(server); err != nil || string(body) != "request" {
		t.Fatalf("request: %q %v", body, err)
	}
	response := strings.Repeat("response", 128)
	if _, err := io.WriteString(server, response); err != nil {
		t.Fatal(err)
	}
	server.CloseWrite()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("bridge did not terminate")
	}
	if body, err := io.ReadAll(host); err != nil || string(body) != response {
		t.Fatalf("response: %q %v", body, err)
	}
}

func TestServerBridgeStopsReadingAfterEarlyResponse(t *testing.T) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	host := os.NewFile(uintptr(fds[0]), "host")
	client := os.NewFile(uintptr(fds[1]), "client")
	defer host.Close()
	defer client.Close()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	upstream, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	server, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	done := make(chan struct{})
	go func() { bridgeServer(client, upstream, time.Second); close(done) }()
	if _, err := io.WriteString(server, "early response"); err != nil {
		t.Fatal(err)
	}
	server.CloseWrite()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("bridge retained a relay slot after an early response")
	}
	if body, err := io.ReadAll(host); err != nil || string(body) != "early response" {
		t.Fatalf("response: %q %v", body, err)
	}
}
