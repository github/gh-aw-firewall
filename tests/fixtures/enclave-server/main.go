// Static OCI fixture. Only the guest supervisor executes this binary.
package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"syscall"
)

func isolation() string {
	cwd, err := os.Getwd()
	if err != nil || cwd != "/app" || os.Getenv("FIXTURE_ENV") != "image" ||
		os.Getuid() != 10001 || os.Getgid() != 10002 {
		return "incorrect OCI process settings"
	}
	var limit syscall.Rlimit
	const rlimitNproc = 6 // Linux amd64
	if syscall.Getrlimit(rlimitNproc, &limit) != nil || limit.Cur != 64 || limit.Max != 64 {
		return "incorrect process limit"
	}
	ifaces, err := net.Interfaces()
	if err != nil || len(ifaces) != 1 || ifaces[0].Name != "lo" {
		return "unexpected network interface"
	}
	var stat syscall.Statfs_t
	if syscall.Statfs("/", &stat) != nil || stat.Flags&syscall.MS_RDONLY == 0 {
		return "writable root"
	}
	const flags = syscall.MS_NOEXEC | syscall.MS_NODEV | syscall.MS_NOSUID
	for _, path := range []string{"/tmp", "/state"} {
		if syscall.Statfs(path, &stat) != nil || stat.Type != 0x01021994 || // TMPFS_MAGIC
			stat.Flags&flags != flags || stat.Blocks*uint64(stat.Bsize) != 8<<20 ||
			os.WriteFile(path+"/probe", []byte("ok"), 0600) != nil {
			return "incorrect tmpfs: " + path
		}
	}
	return "ok"
}

func main() {
	http.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	http.HandleFunc("/isolation", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, isolation())
	})
	http.HandleFunc("/state", func(w http.ResponseWriter, r *http.Request) {
		const file = "/state/value"
		if r.Method == http.MethodPost {
			body, err := io.ReadAll(io.LimitReader(r.Body, 1024))
			if err != nil || os.WriteFile(file, body, 0600) != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			fmt.Fprintf(w, "%s %s", r.Host, r.Header.Get("X-Forwarded-For"))
			return
		}
		http.ServeFile(w, r, file)
	})
	panic(http.ListenAndServe(os.Args[1], nil))
}
