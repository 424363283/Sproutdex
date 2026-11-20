package ops

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

type noticeFrame struct {
	ID    string
	Event string
	Data  string
}

func openNoticeTestStream(t *testing.T, server *httptest.Server, path string, session testRequest, last string) (<-chan noticeFrame, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = strings.TrimPrefix(tradeURL, "http://")
	req.Header.Set("Last-Event-ID", last)
	if session.cookie != nil {
		req.AddCookie(session.cookie)
	}
	client := &http.Client{Transport: &http.Transport{ResponseHeaderTimeout: 5 * time.Second}}
	t.Cleanup(client.CloseIdleConnections)
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("unexpected stream response %d %s", res.StatusCode, res.Header.Get("Content-Type"))
	}
	frames := make(chan noticeFrame, 32)
	go func() {
		defer close(frames)
		var frame noticeFrame
		scan := bufio.NewScanner(res.Body)
		for scan.Scan() {
			key, value, _ := strings.Cut(scan.Text(), ": ")
			switch key {
			case "id":
				frame.ID = value
			case "event":
				frame.Event = value
			case "data":
				frame.Data = value
			case "":
				if frame.Event != "" {
					select {
					case frames <- frame:
					case <-ctx.Done():
						return
					}
					frame = noticeFrame{}
				}
			}
		}
	}()
	return frames, cancel
}

func expectNoticeFrame(t *testing.T, frames <-chan noticeFrame, name string) noticeFrame {
	t.Helper()
	select {
	case frame := <-frames:
		if frame.Event != name {
			t.Fatalf("expected stream event %q, got %q", name, frame.Event)
		}
		return frame
	case <-time.After(8 * time.Second):
		t.Fatalf("timed out waiting for stream event %q", name)
		return noticeFrame{}
	}
}

func noNoticeFrame(t *testing.T, frames <-chan noticeFrame) {
	t.Helper()
	select {
	case frame := <-frames:
		t.Fatalf("unexpected stream event %q", frame.Event)
	case <-time.After(120 * time.Millisecond):
	}
}

func TestAnnouncementsAndInboxAcrossInstances(t *testing.T) {
	db := testDB(t)
	ctx, stop := context.WithCancel(context.Background())
	t.Cleanup(stop)
	cfg := Config{TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true}
	publisher, err := New(ctx, db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	receiver, err := New(ctx, db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	publisher.oidc = &oidcClient{roles: map[string]string{}}
	op := testStaff(t, publisher, "notice-operator", "operator")
	support := testStaff(t, publisher, "notice-support", "support")
	h := publisher.Handler()
	wallet := verifyTestWallet(t, h, 4, "mainnet")
	otherWallet := verifyTestWallet(t, h, 5, "mainnet")
	testWallet := verifyTestWallet(t, h, 4, "testnet")
	_, address := walletForTest(4)
	dsn, err := url.Parse(os.Getenv("SPROUT_OPS_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal("invalid PostgreSQL test URL")
	}
	query := dsn.Query()
	var schemaName string
	if err := db.QueryRow("SELECT current_schema()").Scan(&schemaName); err != nil {
		t.Fatal(err)
	}
	query.Set("application_name", schemaName)
	dsn.RawQuery = query.Encode()
	done := make(chan struct{})
	go func() { receiver.RunNotices(ctx, dsn.String()); close(done) }()
	t.Cleanup(func() { stop(); <-done })
	deadline := time.Now().Add(5 * time.Second)
	for {
		receiver.notices.mu.Lock()
		ready := receiver.notices.ready
		receiver.notices.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("notice listener did not become ready")
		}
		time.Sleep(20 * time.Millisecond)
	}

	server := httptest.NewServer(receiver.Handler())
	t.Cleanup(server.Close)
	public, _ := openNoticeTestStream(t, server, "/v1/announcements/stream?mode=mainnet", testRequest{}, "")
	otherNetwork, _ := openNoticeTestStream(t, server, "/v1/announcements/stream?mode=testnet", testRequest{}, "")
	targeted, closeTargeted := openNoticeTestStream(t, server, "/v1/inbox/stream?mode=mainnet", wallet, "")
	otherPrivate, _ := openNoticeTestStream(t, server, "/v1/inbox/stream?mode=mainnet", otherWallet, "")
	testPrivate, _ := openNoticeTestStream(t, server, "/v1/inbox/stream?mode=testnet", testWallet, "")
	for _, frames := range []<-chan noticeFrame{public, otherNetwork, targeted, otherPrivate, testPrivate} {
		expectNoticeFrame(t, frames, "ready")
	}

	announcements := adminURL + "/admin-api/announcements"
	create := announcementInput{Mode: "mainnet", Title: "公告标题", Body: "发布前看不到的正文"}
	request(t, h, "POST", announcements, create, support, 403)
	request(t, h, "POST", announcements, create, testRequest{cookie: op.cookie}, 403)
	draft := parseData[announcement](t, request(t, h, "POST", announcements, create, op, 201))
	publicURL := tradeURL + "/v1/announcements"
	request(t, h, "GET", publicURL+"/"+draft.ID+"?mode=mainnet", nil, testRequest{}, 404)
	noNoticeFrame(t, public)
	transition := func(item announcement, action string) announcement {
		return parseData[announcement](t, request(t, h, "POST", announcements+"/"+item.ID+"/"+action, map[string]int64{"revision": item.Revision}, op, 200))
	}
	published := transition(draft, "publish")
	frame := expectNoticeFrame(t, public, "announcements.changed")
	var signal map[string]string
	if err := json.Unmarshal([]byte(frame.Data), &signal); err != nil || len(signal) != 2 ||
		signal["mode"] != "mainnet" || signal["version"] != "1" || strings.Contains(frame.Data, draft.Title) {
		t.Fatalf("announcement published unexpected public data %s", frame.Data)
	}
	noNoticeFrame(t, otherNetwork)
	getDetail := func() publicAnnouncement {
		return parseData[publicAnnouncement](t, request(t, h, "GET", publicURL+"/"+draft.ID+"?mode=mainnet", nil, testRequest{}, 200))
	}
	change := announcementInput{Mode: "mainnet", Title: "新版本", Body: "<script>test</script>", Revision: published.Revision}
	edited := parseData[announcement](t, request(t, h, "PATCH", announcements+"/"+draft.ID, change, op, 200))
	if getDetail().Body != draft.Body || !edited.HasChanges {
		t.Fatal("editing a draft changed the public version")
	}
	noNoticeFrame(t, public)

	target := inboxInput{Mode: "mainnet", Audience: "wallet", Address: address, Title: "私信", Body: "仅预定钱包可见", RequestKey: "test-inbox-target"}
	inboxAdmin := adminURL + "/admin-api/inbox"
	request(t, h, "GET", tradeURL+"/v1/inbox?mode=mainnet", nil, testWallet, 401)
	request(t, h, "GET", tradeURL+"/v1/inbox/stream?mode=mainnet", nil, testRequest{}, 401)
	original := parseData[sentMessage](t, request(t, h, "POST", inboxAdmin, target, op, 201))
	repeated := parseData[sentMessage](t, request(t, h, "POST", inboxAdmin, target, op, 200))
	if original.ID != repeated.ID {
		t.Fatal("retry inserted a duplicate inbox message")
	}
	privateFrame := expectNoticeFrame(t, targeted, "inbox.message")
	if !strings.Contains(privateFrame.Data, target.Body) {
		t.Fatal("target wallet did not receive the body")
	}
	noNoticeFrame(t, otherPrivate)
	noNoticeFrame(t, testPrivate)
	noNoticeFrame(t, public)
	closeTargeted()

	all := inboxInput{Mode: "mainnet", Audience: "all", Title: "全体", Body: "仅已验证的本网络用户", RequestKey: "test-inbox-global"}
	// Interrupt the receiving instance's database listener without dropping SSE.
	if _, err := db.Exec("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1", schemaName); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", inboxAdmin, all, op, 201)
	if frame := expectNoticeFrame(t, otherPrivate, "inbox.message"); !strings.Contains(frame.Data, all.Body) {
		t.Fatal("all-users message was lost after listener reconnection")
	}
	noNoticeFrame(t, testPrivate)
	replayed, _ := openNoticeTestStream(t, server, "/v1/inbox/stream?mode=mainnet", wallet, privateFrame.ID)
	if frame := expectNoticeFrame(t, replayed, "inbox.message"); !strings.Contains(frame.Data, all.Body) {
		t.Fatal("SSE reconnect did not replay offline message")
	}
	expectNoticeFrame(t, replayed, "ready")
	lateWallet := verifyTestWallet(t, h, 6, "mainnet")
	for _, tc := range []struct {
		identity testRequest
		want     int
	}{{wallet, 2}, {otherWallet, 1}, {lateWallet, 0}} {
		items := parseData[page[inboxMessage]](t, request(t, h, "GET", tradeURL+"/v1/inbox?mode=mainnet", nil, tc.identity, 200)).Items
		if len(items) != tc.want {
			t.Fatalf("wallet history count %d, expected %d", len(items), tc.want)
		}
	}
	request(t, receiver.Handler(), "POST", tradeURL+"/v1/session/logout", nil, wallet, 204)
	select {
	case _, open := <-replayed:
		if open {
			t.Fatal("revoked stream delivered another frame")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("wallet logout did not close private stream")
	}

	published = transition(edited, "publish")
	if frame := expectNoticeFrame(t, public, "announcements.changed"); frame.ID != "2" {
		t.Fatal("public revision was affected by private messages")
	}
	if getDetail().Body != change.Body {
		t.Fatal("revised body was not published")
	}
	transition(published, "withdraw")
	expectNoticeFrame(t, public, "announcements.changed")
	request(t, h, "GET", publicURL+"/"+draft.ID+"?mode=mainnet", nil, testRequest{}, 404)
}
