// Static OCI fixture for the Cloud Hypervisor browser enclave.
// Only the guest supervisor executes this binary inside the browser microVM.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"syscall"
	"time"
)

type declarativeStep struct {
	Action          string `json:"action"`
	Path            string `json:"path,omitempty"`
	Selector        string `json:"selector,omitempty"`
	Value           string `json:"value,omitempty"`
	Type            string `json:"type,omitempty"`
	MessageContains string `json:"message_contains,omitempty"`
	MinCount        *int   `json:"min_count,omitempty"`
	TextContains    string `json:"text_contains,omitempty"`
	MaxBytes        int    `json:"max_bytes,omitempty"`
}

type actionRequest struct {
	Action  string            `json:"action"`
	URL     string            `json:"url,omitempty"`
	Method  string            `json:"method,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Body    string            `json:"body,omitempty"`
	Target  string            `json:"target,omitempty"`
	Steps   []declarativeStep `json:"steps,omitempty"`
}

func checkIsolation() string {
	cwd, err := os.Getwd()
	if err != nil || cwd != "/app" || os.Getuid() != 10001 || os.Getgid() != 10002 {
		return "incorrect OCI process settings"
	}
	if os.Getenv("HTTP_PROXY") != "http://127.0.0.1:3128" || os.Getenv("NO_PROXY") != "" {
		return "incorrect mandatory proxy environment"
	}
	ifaces, err := net.Interfaces()
	if err != nil || len(ifaces) != 1 || ifaces[0].Name != "lo" {
		return "unexpected network interface"
	}
	// Verify direct non-proxy external egress fails due to zero external NIC.
	conn, err := net.DialTimeout("tcp", "169.254.169.254:80", 500*time.Millisecond)
	if err == nil {
		conn.Close()
		return "direct external egress unexpectedly succeeded"
	}
	// Verify guest code cannot open AF_VSOCK sockets directly (blocked by seccomp).
	const afVsock = 40
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.Close(fd)
		return "AF_VSOCK unexpectedly allowed for guest code"
	}
	if !errors.Is(err, syscall.EPERM) && !errors.Is(err, syscall.EACCES) {
		return fmt.Sprintf("unexpected AF_VSOCK error: %v", err)
	}
	// Verify read-only rootfs and bounded /tmp + /dev/shm tmpfs mounts.
	var stat syscall.Statfs_t
	if syscall.Statfs("/", &stat) != nil || stat.Flags&syscall.MS_RDONLY == 0 {
		return "writable root"
	}
	if os.WriteFile("/probe", []byte("no"), 0600) == nil {
		return "root write succeeded"
	}
	const flags = syscall.MS_NOEXEC | syscall.MS_NODEV | syscall.MS_NOSUID
	expected := map[string]uint64{
		"/tmp":     8 << 20,
		"/dev/shm": 16 << 20,
	}
	for path, size := range expected {
		if syscall.Statfs(path, &stat) != nil || stat.Type != 0x01021994 || // TMPFS_MAGIC
			stat.Flags&flags != flags || stat.Blocks*uint64(stat.Bsize) != size ||
			os.WriteFile(path+"/probe", []byte("ok"), 0600) != nil {
			return "incorrect tmpfs: " + path
		}
	}
	return "ok"
}

func doProxyFetch(req actionRequest) map[string]any {
	proxyURL, err := url.Parse(os.Getenv("HTTP_PROXY"))
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			Proxy: http.ProxyURL(proxyURL),
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	var bodyReader io.Reader
	if req.Body != "" {
		bodyReader = bytes.NewBufferString(req.Body)
	}
	httpReq, err := http.NewRequest(method, req.URL, bodyReader)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	for k, v := range req.Headers {
		if strings.EqualFold(k, "host") {
			httpReq.Host = v
		} else {
			httpReq.Header.Set(k, v)
		}
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return map[string]any{
		"status": resp.StatusCode,
		"body":   string(body),
	}
}

func doConnectProbe(target string) map[string]any {
	conn, err := net.DialTimeout("tcp", "127.0.0.1:3128", 5*time.Second)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, err = fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	return map[string]any{"statusLine": strings.TrimSpace(line)}
}

func extractTitle(html string) string {
	start := strings.Index(html, "<title>")
	end := strings.Index(html, "</title>")
	if start >= 0 && end > start+7 {
		return html[start+7 : end]
	}
	return ""
}

func extractAlertMessage(text string) (string, bool) {
	idx := strings.Index(text, "alert('")
	if idx < 0 {
		return "", false
	}
	rest := text[idx+len("alert('"):]
	end := strings.Index(rest, "')")
	if end < 0 {
		return "", false
	}
	return rest[:end], true
}

func doDeclarativeRun(steps []declarativeStep) map[string]any {
	origin := os.Getenv("AWF_BROWSER_TARGET_ORIGIN")
	if origin == "" {
		origin = "http://127.0.0.1:8080"
	}
	currentPath := ""
	title := ""
	dom := ""
	filledValue := ""
	dialogs := []map[string]any{}
	assertions := []map[string]any{}
	stepResults := []map[string]any{}
	runError := ""

	for i, step := range steps {
		switch step.Action {
		case "goto":
			res := doProxyFetch(actionRequest{Action: "fetch", Method: "GET", URL: origin + step.Path})
			if errMsg, hasErr := res["error"].(string); hasErr {
				runError = errMsg
				stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": false, "error": errMsg})
				break
			}
			currentPath = step.Path
			body, _ := res["body"].(string)
			dom = body
			title = extractTitle(body)
			if msg, ok := extractAlertMessage(body); ok {
				dialogs = append(dialogs, map[string]any{"type": "alert", "message": msg, "url": currentPath})
			}
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		case "fill":
			filledValue = step.Value
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		case "click", "submit":
			searchPath := "/api/search?q=" + url.QueryEscape(filledValue)
			res := doProxyFetch(actionRequest{Action: "fetch", Method: "GET", URL: origin + searchPath})
			if body, ok := res["body"].(string); ok {
				dom = dom + "\n" + body
			}
			if msg, ok := extractAlertMessage(filledValue); ok {
				dialogs = append(dialogs, map[string]any{"type": "alert", "message": msg, "url": currentPath})
			}
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		case "wait_for", "snapshot":
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		case "assert_dialog":
			minCount := 1
			if step.MinCount != nil {
				minCount = *step.MinCount
			}
			matched := 0
			for _, d := range dialogs {
				if step.Type != "" && d["type"] != step.Type {
					continue
				}
				if step.MessageContains != "" && !strings.Contains(fmt.Sprint(d["message"]), step.MessageContains) {
					continue
				}
				matched++
			}
			passed := matched >= minCount
			assertions = append(assertions, map[string]any{
				"step_index": i,
				"action":     "assert_dialog",
				"passed":     passed,
				"detail":     fmt.Sprintf("matched %d dialog(s)", matched),
			})
			if !passed {
				runError = "dialog assertion failed"
				stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": false, "error": runError})
				break
			}
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		case "assert_dom":
			passed := step.TextContains == "" || strings.Contains(dom, step.TextContains)
			assertions = append(assertions, map[string]any{
				"step_index": i,
				"action":     "assert_dom",
				"passed":     passed,
				"detail":     "dom assertion evaluated",
			})
			if !passed {
				runError = "dom assertion failed"
				stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": false, "error": runError})
				break
			}
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": true})
		default:
			runError = "unsupported step: " + step.Action
			stepResults = append(stepResults, map[string]any{"index": i, "action": step.Action, "ok": false, "error": runError})
		}
		if runError != "" {
			break
		}
	}

	status := "ok"
	if runError != "" {
		status = "error"
	}
	out := map[string]any{
		"status": status,
		"observation": map[string]any{
			"path":           currentPath,
			"title":          title,
			"dom_snapshot":   dom,
			"dom_truncated":  false,
			"dialogs":        dialogs,
			"console_errors": []string{},
			"page_errors":    []string{},
			"assertions":     assertions,
			"step_results":   stepResults,
		},
	}
	if runError != "" {
		out["error"] = runError
	}
	return out
}

func main() {
	http.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	http.HandleFunc("/action", func(w http.ResponseWriter, r *http.Request) {
		var req actionRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var result any
		switch req.Action {
		case "isolation":
			result = map[string]any{"isolation": checkIsolation()}
		case "fetch":
			result = doProxyFetch(req)
		case "connect":
			result = doConnectProbe(req.Target)
		case "run":
			result = doDeclarativeRun(req.Steps)
		default:
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
	addr := "127.0.0.1:9223"
	if len(os.Args) > 1 {
		addr = os.Args[1]
	}
	panic(http.ListenAndServe(addr, nil))
}
