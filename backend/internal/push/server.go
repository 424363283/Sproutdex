package push

import (
	"errors"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Topic versions are independent for mainnet and testnet.
type versions [2]map[string]string

type snapshot struct {
	versions versions
	ready    bool
	changed  chan struct{}
}

type Server struct {
	mu       sync.Mutex
	state    snapshot
	slots    chan struct{}
	upgrader websocket.Upgrader
}

func New(origins string) (*Server, error) {
	allowed := make(map[string]string)
	for _, value := range strings.Split(origins, ",") {
		u, err := url.Parse(strings.TrimSuffix(strings.TrimSpace(value), "/"))
		if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			return nil, errors.New("SPROUT_PUSH_ORIGINS must contain valid trading origins")
		}
		host := u.Hostname()
		loopback := host == "127.0.0.1" || host == "::1" || host == "localhost"
		if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
			return nil, errors.New("public push origins require HTTPS outside loopback")
		}
		allowed[u.String()] = u.Host
	}
	return &Server{
		state: snapshot{changed: make(chan struct{})},
		slots: make(chan struct{}, 2048),
		upgrader: websocket.Upgrader{
			HandshakeTimeout: 5 * time.Second,
			CheckOrigin: func(r *http.Request) bool {
				host, ok := allowed[r.Header.Get("Origin")]
				return ok && r.Host == host
			},
		},
	}, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !s.current().ready {
			http.Error(w, "public push not ready", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /v1/push/ws", s.stream)
	return mux
}

func (s *Server) current() snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *Server) update(next versions, ready bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !maps.Equal(s.state.versions[0], next[0]) || !maps.Equal(s.state.versions[1], next[1]) || s.state.ready != ready {
		close(s.state.changed)
		s.state = snapshot{versions: next, ready: ready, changed: make(chan struct{})}
	}
}

type signal struct {
	Type     string            `json:"type"`
	Mode     string            `json:"mode"`
	Topic    string            `json:"topic,omitempty"`
	Version  string            `json:"version,omitempty"`
	Versions map[string]string `json:"versions,omitempty"`
}

func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	mode := r.URL.Query().Get("mode")
	index := 0
	switch mode {
	case "mainnet":
	case "testnet":
		index = 1
	default:
		http.Error(w, "invalid mode", http.StatusBadRequest)
		return
	}
	state := s.current()
	if !state.ready {
		http.Error(w, "public push not ready", http.StatusServiceUnavailable)
		return
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		http.Error(w, "connection limit reached", http.StatusServiceUnavailable)
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(1024)
	_ = conn.SetReadDeadline(time.Now().Add(55 * time.Second))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(55 * time.Second)) })
	disconnected := make(chan struct{})
	go func() {
		defer close(disconnected)
		// Read control frames. Clients do not send application messages.
		_, _, _ = conn.NextReader()
	}()
	send := func(event signal) error {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteJSON(event)
	}
	revisions := state.versions[index]
	if err := send(signal{Type: "ready", Mode: mode, Versions: revisions}); err != nil {
		return
	}
	heartbeat := time.NewTicker(20 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-disconnected:
			return
		case <-r.Context().Done():
			return
		case <-state.changed:
			state = s.current()
			if !state.ready {
				return
			}
			next := state.versions[index]
			for topic, version := range next {
				if version == revisions[topic] {
					continue
				}
				if err := send(signal{Type: "public.changed", Mode: mode, Topic: topic, Version: version}); err != nil {
					return
				}
			}
			revisions = next
		case <-heartbeat.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				return
			}
		}
	}
}
