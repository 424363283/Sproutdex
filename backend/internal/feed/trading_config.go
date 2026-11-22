package feed

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type publishedSnapshot struct {
	Mode             string
	Revision         int64
	FeeRateTenthsBps *int `json:"feeRateTenthsBps"`
	Funding          struct {
		DepositEnabled bool
		Announcement   string
	}
}

type PublishedConfig struct {
	endpoint    string
	token       string
	mode        string
	client      *http.Client
	mu          sync.Mutex
	snapshot    *publishedSnapshot
	unavailable bool
	expires     time.Time
}

func NewPublishedConfig(endpoint, token, mode string) (*PublishedConfig, error) {
	if endpoint == "" || mode == "demo" {
		return nil, nil
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || len(token) < 32 {
		return nil, errors.New("configure a valid SPROUT_OPS_URL and SPROUT_OPS_INTERNAL_TOKEN")
	}
	return &PublishedConfig{
		endpoint: strings.TrimRight(endpoint, "/") + "/internal/trading-config?mode=" + url.QueryEscape(mode),
		token:    token, mode: mode,
		client: &http.Client{Timeout: 1800 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}, nil
}

func (c *PublishedConfig) read() (*publishedSnapshot, bool) {
	if c == nil {
		return nil, true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Now().Before(c.expires) {
		return c.snapshot, !c.unavailable
	}
	c.snapshot, c.unavailable = c.fetch()
	c.expires = time.Now().Add(5 * time.Second)
	return c.snapshot, !c.unavailable
}

func (c *PublishedConfig) fetch() (*publishedSnapshot, bool) {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, c.endpoint, nil)
	if err != nil {
		return nil, true
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	res, err := c.client.Do(req)
	if err != nil {
		return nil, true
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, false
	}
	if res.StatusCode != http.StatusOK {
		return nil, true
	}
	var value publishedSnapshot
	if json.NewDecoder(io.LimitReader(res.Body, 16<<10)).Decode(&value) != nil || value.Mode != c.mode || value.Revision <= 0 ||
		(value.FeeRateTenthsBps != nil && (*value.FeeRateTenthsBps < 1 || *value.FeeRateTenthsBps > 100)) {
		return nil, true
	}
	return &value, false
}

func (s Server) tradingConfig(w http.ResponseWriter, _ *http.Request) {
	snapshot, available := s.Published.read()
	depositStatus := "unavailable"
	switch {
	case available && s.Published != nil && snapshot == nil:
		depositStatus = "awaiting_publication"
	case snapshot != nil && !snapshot.Funding.DepositEnabled:
		depositStatus = "paused"
	case snapshot != nil && s.Funding != nil && s.Funding.DepositEnabled():
		depositStatus = "enabled"
	}
	out := map[string]any{
		"mode": s.Mode, "funding": map[string]any{
			"depositEnabled": depositStatus == "enabled", "depositStatus": depositStatus,
			"withdrawEnabled": s.Funding != nil && s.Funding.WithdrawEnabled(),
		},
	}
	if available {
		out["serviceFee"] = nil
		if s.ServiceFee != nil && s.ServiceFee.RateTenthsBps > 0 {
			out["serviceFee"] = s.ServiceFee
		}
		if snapshot != nil {
			out["revision"] = snapshot.Revision
			out["announcement"] = snapshot.Funding.Announcement
			switch {
			case snapshot.FeeRateTenthsBps == nil:
				out["serviceFee"] = nil
			case s.ServiceFee != nil:
				out["serviceFee"] = &ServiceFee{Recipient: s.ServiceFee.Recipient, RateTenthsBps: *snapshot.FeeRateTenthsBps}
			default:
				// An enabled rate without a deployment-pinned recipient
				// must never silently become an unpriced order.
				delete(out, "serviceFee")
			}
		}
	}
	reply(w, http.StatusOK, out)
}

func (s Server) fundingQuote(w http.ResponseWriter, r *http.Request) {
	if s.Funding == nil {
		reply(w, http.StatusForbidden, map[string]string{"error": "funding_disabled"})
		return
	}
	s.Funding.ServeQuote(w, r, func() bool {
		snapshot, _ := s.Published.read()
		return snapshot != nil && snapshot.Funding.DepositEnabled
	})
}

func (s Server) withdrawalAvailability(w http.ResponseWriter, r *http.Request) {
	if s.Funding == nil {
		reply(w, http.StatusForbidden, map[string]string{"error": "funding_disabled"})
		return
	}
	s.Funding.ServeWithdrawalAvailability(w, r)
}
