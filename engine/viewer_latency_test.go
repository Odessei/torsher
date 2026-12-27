package main

import (
	"context"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"testing"
	"time"
)

func TestTrackerStatusDuringDurableWrite(t *testing.T) {
	m := newPrivateTrackerManager(context.Background(), nil, 0)
	defer m.cancel()
	live := new(torrent.Torrent)
	ack := make(chan struct{})
	m.mu.Lock()
	defer m.mu.Unlock()
	m.active[live] = &privateAnnounceState{seconds: 12, code: trackerHTTPDenied}
	m.acks[live] = ack
	m.publish(live)
	// Hold the writer lock for the entire read, as on a congested disk.
	done := make(chan privateStatus, 1)
	go func() {
		seconds, code, ok, _ := m.status(live, 2)
		if !ok {
			seconds = -1
		}
		done <- privateStatus{seconds: seconds, code: code}
	}()
	select {
	case got := <-done:
		if got.seconds != 12 || got.code != trackerHTTPStatus {
			t.Fatalf("wrong status: %+v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("reader waited for writer")
	}
	close(ack)
	if seconds, _, accepted, _ := m.status(live, 20); accepted || seconds != 20 {
		t.Fatal("stale acknowledgement or regressed counter")
	}
	delete(m.active, live)
	delete(m.acks, live)
	m.publish(live)
	if _, exists := m.published.Load(live); exists {
		t.Fatal("retained dropped torrent")
	}
}

func TestSessionWriteDoesNotBlockOtherShard(t *testing.T) {
	s, err := newSession(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s.mu[0].Lock()
	defer s.mu[0].Unlock()
	done := make(chan error, 1)
	go func() { done <- s.update(metainfo.Hash{1}, func(r *savedTorrent) { r.Uploaded++ }) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
		if s.get(metainfo.Hash{1}).Uploaded != 1 {
			t.Fatal("write missing")
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated session write blocked")
	}
}
