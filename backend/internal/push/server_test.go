package push

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPublicStreamSendsOnlyNetworkVersions(t *testing.T) {
	const site = "http://127.0.0.1:5173"
	public, err := New(site)
	if err != nil {
		t.Fatal(err)
	}
	public.update(versions{{"announcements": "4"}, {"announcements": "10"}}, true)
	server := httptest.NewServer(public.Handler())
	t.Cleanup(server.Close)
	endpoint := "ws" + strings.TrimPrefix(server.URL, "http") + "/v1/push/ws?mode="
	dial := func(mode, origin string) (*websocket.Conn, *http.Response, error) {
		return websocket.DefaultDialer.Dial(endpoint+mode, http.Header{
			"Host": {strings.TrimPrefix(site, "http://")}, "Origin": {origin},
		})
	}
	_, response, err := dial("mainnet", "http://127.0.0.1:5174")
	if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
		t.Fatal("expected the unconfigured origin to be rejected")
	}
	response.Body.Close()

	open := func(mode string) *websocket.Conn {
		t.Helper()
		conn, _, err := dial(mode, site)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		return conn
	}
	read := func(conn *websocket.Conn) signal {
		t.Helper()
		var data signal
		if err := conn.ReadJSON(&data); err != nil {
			t.Fatal(err)
		}
		return data
	}
	mainnet, testnet := open("mainnet"), open("testnet")
	for _, check := range []struct {
		conn    *websocket.Conn
		mode    string
		version string
	}{{mainnet, "mainnet", "4"}, {testnet, "testnet", "10"}} {
		if data := read(check.conn); data.Type != "ready" || data.Mode != check.mode || data.Versions["announcements"] != check.version {
			t.Fatalf("unexpected ready signal: %+v", data)
		}
	}
	expect := func(conn *websocket.Conn, mode, topic, version string) {
		t.Helper()
		if data := read(conn); data.Type != "public.changed" || data.Mode != mode || data.Topic != topic || data.Version != version || data.Versions != nil {
			t.Fatalf("unexpected topic change: %+v", data)
		}
	}
	public.update(versions{{"announcements": "5"}, {"announcements": "10"}}, true)
	expect(mainnet, "mainnet", "announcements", "5")
	public.update(versions{{"announcements": "5"}, {"announcements": "10", "system-status": "1"}}, true)
	expect(testnet, "testnet", "system-status", "1")
}
