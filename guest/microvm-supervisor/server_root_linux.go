package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

const (
	serverDisk       = "/dev/vdb"
	serverRoot       = "/workspace"
	serverMountFlags = syscall.MS_NODEV | syscall.MS_NOSUID
)

type serverConfig struct {
	Argv               []string `json:"argv"`
	Env                []string `json:"env"`
	WorkingDir         string   `json:"workingDir"`
	User               string   `json:"user"`
	StopSignal         string   `json:"stopSignal"`
	Port               uint16   `json:"port"`
	TmpfsBytes         uint64   `json:"tmpfsBytes"`
	PidsLimit          uint64   `json:"pidsLimit"`
	WritablePaths      []string `json:"writablePaths"`
	ShmBytes           uint64   `json:"shmBytes,omitempty"`
	ProxyPort          uint16   `json:"proxyPort,omitempty"`
	HostProxyVsockPort uint32   `json:"hostProxyVsockPort,omitempty"`
}

// Leave the disk positioned at the first tar byte, without read-ahead.
func readServerConfig(r io.Reader) (serverConfig, error) {
	var c serverConfig
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil || n == 0 || n > 64<<10 {
		return c, errors.New("invalid server configuration length")
	}
	raw := make([]byte, n)
	if _, err := io.ReadFull(r, raw); err != nil {
		return c, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&c) != nil || ensureEOF(decoder) != nil ||
		len(c.Argv) == 0 || c.Argv[0] == "" || !filepath.IsAbs(c.WorkingDir) ||
		c.Port == 0 || c.TmpfsBytes == 0 || c.PidsLimit == 0 || c.PidsLimit > 1<<22 {
		return c, errors.New("invalid server configuration")
	}
	if (c.ProxyPort == 0) != (c.HostProxyVsockPort == 0) {
		return c, errors.New("invalid server proxy configuration")
	}
	if c.ProxyPort != 0 && (c.ProxyPort == c.Port || c.HostProxyVsockPort < 1024 || c.HostProxyVsockPort > 65535) {
		return c, errors.New("invalid server proxy port configuration")
	}
	if c.ShmBytes > 1<<34 {
		return c, errors.New("invalid server shared memory size")
	}
	for _, variable := range c.Env {
		if strings.IndexByte(variable, '=') <= 0 || strings.ContainsRune(variable, 0) {
			return c, errors.New("invalid server environment")
		}
	}
	for _, path := range c.WritablePaths {
		if !filepath.IsAbs(path) || path == "/" || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
			return c, errors.New("invalid server writable path")
		}
		switch strings.SplitN(path[1:], "/", 2)[0] {
		case "proc", "sys", "dev", "etc", "usr", "bin", "sbin", "lib", "lib64", "boot", "root", "tmp", "busybox":
			return c, errors.New("reserved server writable path")
		}
	}
	return c, nil
}

// Only PID 1 has access to the image until all mounts are in place. Never
// follow an image-provided link, even in an intermediate path component.
func prepareServerDirectory(root, path string) error {
	if !filepath.IsAbs(path) || path == "/" || filepath.Clean(path) != path {
		return errors.New("invalid server directory")
	}
	for _, component := range strings.Split(path[1:], "/") {
		root = filepath.Join(root, component)
		if err := os.Mkdir(root, 0755); err != nil && !os.IsExist(err) {
			return err
		}
		info, err := os.Lstat(root)
		if err != nil || !info.IsDir() {
			return errors.New("server mount requires real directories")
		}
	}
	return nil
}

func mountServerRoot(disk *os.File, c serverConfig) error {
	if err := syscall.Mount("tmpfs", serverRoot, "tmpfs", serverMountFlags, "mode=0755"); err != nil {
		return err
	}
	// GNU tar runs from the trusted guest root. Keep its default traversal
	// protections and never use the image environment or executable search path.
	tar := exec.Command("/bin/tar", "--extract", "--numeric-owner", "--file=-")
	tar.Dir, tar.Stdin, tar.Env = serverRoot, disk, []string{}
	if err := tar.Run(); err != nil {
		return fmt.Errorf("extract server filesystem: %w", err)
	}
	for _, path := range append([]string{"/dev", "/proc", "/tmp"}, c.WritablePaths...) {
		if err := prepareServerDirectory(serverRoot, path); err != nil {
			return err
		}
	}
	if err := syscall.Mount("", serverRoot, "", syscall.MS_REMOUNT|syscall.MS_RDONLY|serverMountFlags, ""); err != nil {
		return err
	}
	const flags = serverMountFlags | syscall.MS_NOEXEC
	if err := syscall.Mount("proc", serverRoot+"/proc", "proc", flags|syscall.MS_RDONLY, "hidepid=2"); err != nil {
		return err
	}
	if err := mountServerDevices(c.ShmBytes); err != nil {
		return err
	}
	// Mount parents first, then recreate any nested targets hidden by them.
	slices.Sort(c.WritablePaths)
	paths := append([]string{"/tmp"}, slices.Compact(c.WritablePaths)...)
	for i, path := range paths {
		if slices.ContainsFunc(paths[:i], func(parent string) bool { return pathsOverlap(parent, path) }) {
			if err := prepareServerDirectory(serverRoot, path); err != nil {
				return err
			}
		}
		if err := syscall.Mount("tmpfs", serverRoot+path, "tmpfs", flags, fmt.Sprintf("mode=1777,size=%d", c.TmpfsBytes)); err != nil {
			return err
		}
	}
	return nil
}

func mountServerDevices(shmBytes uint64) error {
	const dev = serverRoot + "/dev"
	const flags = syscall.MS_NOSUID | syscall.MS_NOEXEC
	if err := syscall.Mount("tmpfs", dev, "tmpfs", flags, "mode=0755,size=1m"); err != nil {
		return err
	}
	for name, minor := range map[string]int{"null": 3, "zero": 5, "full": 7, "random": 8, "urandom": 9} {
		path := dev + "/" + name
		if err := syscall.Mknod(path, syscall.S_IFCHR|0666, 1<<8|minor); err != nil {
			return err
		}
		if err := os.Chmod(path, 0666); err != nil {
			return err
		}
	}
	for name, target := range map[string]string{"fd": "/proc/self/fd", "stdin": "fd/0", "stdout": "fd/1", "stderr": "fd/2"} {
		if err := os.Symlink(target, dev+"/"+name); err != nil {
			return err
		}
	}
	if shmBytes > 0 {
		if err := os.Mkdir(dev+"/shm", 0755); err != nil {
			return err
		}
	}
	if err := syscall.Mount("", dev, "", syscall.MS_REMOUNT|syscall.MS_RDONLY|flags, ""); err != nil {
		return err
	}
	if shmBytes > 0 {
		if err := syscall.Mount("tmpfs", dev+"/shm", "tmpfs", serverMountFlags|syscall.MS_NOEXEC, fmt.Sprintf("mode=1777,size=%d", shmBytes)); err != nil {
			return err
		}
	}
	return nil
}
