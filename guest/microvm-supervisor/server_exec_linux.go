package main

import (
	"bufio"
	"errors"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

const unprivilegedID = 65534

func serverID(value string) (int, error) {
	id, err := strconv.ParseUint(value, 10, 32)
	if err != nil || id >= 1<<31 {
		return 0, errors.New("invalid server identity")
	}
	if id == 0 {
		return unprivilegedID, nil
	}
	return int(id), nil
}

// Resolve OCI names locally; never load NSS modules or follow links from
// untrusted account databases while privileged.
func lookupServerAccount(root, file, value string) ([]string, error) {
	etc, err := os.Lstat(root + "/etc")
	if err != nil || !etc.IsDir() {
		return nil, errors.New("missing server account directory")
	}
	path := root + "/etc/" + file
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return nil, errors.New("invalid server account file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) >= 4 && fields[0] == value {
			return fields, nil
		}
	}
	return nil, errors.New("unknown server account")
}

func lookupServerUID(root string, uid int) ([]string, error) {
	etc, err := os.Lstat(root + "/etc")
	if err != nil || !etc.IsDir() {
		return nil, errors.New("missing server account directory")
	}
	path := root + "/etc/passwd"
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return nil, errors.New("invalid server account file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) >= 4 && fields[2] == strconv.Itoa(uid) {
			return fields, nil
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return nil, errors.New("unknown server account")
}

func serverIdentity(root, user string) (int, int, error) {
	name, group, explicit := strings.Cut(user, ":")
	if name == "" || name == "root" {
		name = "0"
	}
	uid, err := serverID(name)
	var passwdEntry []string
	if err != nil {
		passwdEntry, err = lookupServerAccount(root, "passwd", name)
		if err != nil {
			return 0, 0, err
		}
		uid, err = serverID(passwdEntry[2])
		if err != nil {
			return 0, 0, err
		}
	} else if !explicit {
		passwdEntry, _ = lookupServerUID(root, uid)
	}
	if !explicit {
		if len(passwdEntry) >= 4 {
			gid, err := serverID(passwdEntry[3])
			return uid, gid, err
		}
		return uid, uid, nil
	}
	if group == "root" {
		group = "0"
	}
	gid, err := serverID(group)
	if err != nil {
		entry, err := lookupServerAccount(root, "group", group)
		if err != nil {
			return 0, 0, err
		}
		gid, err = serverID(entry[2])
		if err != nil {
			return 0, 0, err
		}
	}
	return uid, gid, nil
}

// Only the supervisor can use vsock. On the supported x86_64 guest, reject
// alternate syscall ABIs and io_uring socket creation as well.
func restrictServerSockets() error {
	if runtime.GOARCH != "amd64" {
		return errors.New("unsupported server architecture")
	}
	const (
		loadWord = 0x20
		jumpEq   = 0x15
		jumpGE   = 0x35
		ret      = 0x06
		deny     = 0x50000 | uint32(syscall.EPERM)
		allow    = 0x7fff0000
	)
	filter := []syscall.SockFilter{
		{Code: loadWord, K: 4}, // seccomp_data.arch
		{Code: jumpEq, K: 0xc000003e, Jt: 1},
		{Code: ret, K: deny},
		{Code: loadWord, K: 0},            // syscall number
		{Code: jumpGE, K: 1 << 30, Jt: 5}, // x32
		{Code: jumpEq, K: 425, Jt: 4},     // io_uring_setup
		{Code: jumpEq, K: 41, Jf: 2},      // socket
		{Code: loadWord, K: 16},           // domain
		{Code: jumpEq, K: afVsock, Jt: 1},
		{Code: ret, K: allow},
		{Code: ret, K: deny},
	}
	program := syscall.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	_, _, errno := syscall.Syscall(syscall.SYS_PRCTL, syscall.PR_SET_SECCOMP, 2, uintptr(unsafe.Pointer(&program)))
	runtime.KeepAlive(filter)
	if errno != 0 {
		return errno
	}
	return nil
}

func serverEnvironment(environment []string) ([]string, string) {
	search := "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	hasPath := false
	for _, variable := range environment {
		if value, ok := strings.CutPrefix(variable, "PATH="); ok {
			hasPath = true
			search = value
		}
	}
	if !hasPath {
		environment = append(append([]string(nil), environment...), "PATH="+search)
	}
	return environment, search
}

// A fresh copy of the trusted static supervisor performs all irreversible
// changes. OCI environment variables are supplied only to the final exec.
func execServer() error {
	runtime.LockOSThread()
	disk, err := os.Open(serverDisk)
	if err != nil {
		return err
	}
	c, err := readServerConfig(disk)
	disk.Close()
	if err != nil {
		return err
	}
	uid, gid, err := serverIdentity(serverRoot, c.User)
	if err != nil {
		return err
	}
	if err := syscall.Chroot(serverRoot); err != nil {
		return err
	}
	if err := os.Chdir("/"); err != nil {
		return err
	}
	if err := syscall.Setrlimit(rlimitNproc, &syscall.Rlimit{Cur: c.PidsLimit, Max: c.PidsLimit}); err != nil {
		return err
	}
	if err := syscall.Setgroups(nil); err != nil {
		return err
	}
	for cap := 0; cap < 64; cap++ {
		_, _, errno := syscall.Syscall(syscall.SYS_PRCTL, prCapbsetDrop, uintptr(cap), 0)
		if errno == syscall.EINVAL {
			break
		}
		if errno != 0 {
			return errno
		}
	}
	if err := syscall.Setgid(gid); err != nil {
		return err
	}
	if err := syscall.Setuid(uid); err != nil {
		return err
	}
	if err := setNoNewPrivilegesAllThreads(); err != nil {
		return err
	}
	if err := os.Chdir(c.WorkingDir); err != nil {
		return err
	}
	os.Clearenv()
	environment, search := serverEnvironment(c.Env)
	if err := os.Setenv("PATH", search); err != nil {
		return err
	}
	path, err := exec.LookPath(c.Argv[0])
	if err != nil {
		return err
	}
	if err := restrictServerSockets(); err != nil {
		return err
	}
	return syscall.Exec(path, c.Argv, environment)
}
