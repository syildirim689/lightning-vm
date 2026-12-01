package main

// TEST ONLY: vcsim does not implement AcquireTicket, and it has no console. This adds a WebMKS-like
// ticket and a TLS WebSocket endpoint that speaks a minimal RFB 003.008 server (what ESXi's WebMKS
// ticket endpoint speaks, too), so the console chain (API -> adapter -> gateway -> "ESXi") and the
// browser's noVNC client can be exercised. It is not VMware's server.

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/vmware/govmomi/simulator"
	"github.com/vmware/govmomi/vim25/methods"
	"github.com/vmware/govmomi/vim25/soap"
	"github.com/vmware/govmomi/vim25/types"
)

type fakeWebMKS struct {
	host, port   string
	sha1, sha256 string
	mu           sync.Mutex
	tickets      map[string]string // ticket -> VM name, single use
}

func newFakeWebMKS(host, port string) (*fakeWebMKS, *tls.Config) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: host},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), DNSNames: []string{host}}
	if ip := net.ParseIP(host); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		log.Fatal(err)
	}
	s1, s256 := sha1.Sum(der), sha256.Sum256(der)
	f := &fakeWebMKS{host: host, port: port, sha1: hex.EncodeToString(s1[:]), sha256: hex.EncodeToString(s256[:]), tickets: map[string]string{}}
	return f, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
}

func (f *fakeWebMKS) issue(vm string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	t := hex.EncodeToString(b)
	f.mu.Lock()
	f.tickets[t] = vm
	f.mu.Unlock()
	return t
}

func (f *fakeWebMKS) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	t := strings.TrimPrefix(r.URL.Path, "/ticket/")
	f.mu.Lock()
	vm, ok := f.tickets[t]
	delete(f.tickets, t)
	f.mu.Unlock()
	if !ok {
		http.Error(w, "unknown or used ticket", http.StatusForbidden)
		return
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"binary", "base64", "uint8utf8"}})
	if err != nil {
		return
	}
	defer c.CloseNow()
	ctx := r.Context()
	_ = serveRFB(websocket.NetConn(ctx, c, websocket.MessageBinary), vm) // ends when the client goes away
}

// Screen size of the fake console and the one colour it shows.
const rfbWidth, rfbHeight = 160, 100

var rfbColour = [3]byte{0x1f, 0x6f, 0xb4}

// rfbFormat is the pixel format the client asked for (true colour only, like noVNC uses).
type rfbFormat struct {
	bpp   byte
	big   bool
	max   [3]uint16
	shift [3]byte
}

func (f rfbFormat) wire() []byte {
	b := make([]byte, 16)
	b[0], b[1], b[3] = f.bpp, 24, 1
	if f.big {
		b[2] = 1
	}
	for i := 0; i < 3; i++ {
		binary.BigEndian.PutUint16(b[4+2*i:], f.max[i])
		b[10+i] = f.shift[i]
	}
	return b
}

func parseRFBFormat(b []byte) rfbFormat {
	f := rfbFormat{bpp: b[0], big: b[2] != 0}
	if f.bpp != 8 && f.bpp != 16 {
		f.bpp = 32
	}
	for i := 0; i < 3; i++ {
		f.max[i] = binary.BigEndian.Uint16(b[4+2*i:])
		f.shift[i] = b[10+i] & 31
	}
	return f
}

// pixel is the solid colour in the client's format.
func (f rfbFormat) pixel() []byte {
	var v uint32
	for i := 0; i < 3; i++ {
		v |= (uint32(rfbColour[i]) * uint32(f.max[i]) / 255) << f.shift[i]
	}
	n := int(f.bpp) / 8
	p := make([]byte, n)
	for i := 0; i < n; i++ {
		if f.big {
			p[n-1-i] = byte(v >> (8 * i))
		} else {
			p[i] = byte(v >> (8 * i))
		}
	}
	return p
}

// serveRFB speaks just enough RFB 003.008: security type None, a fixed screen, one solid raw rectangle for each
// non-incremental update request (later incremental ones have nothing new to say). Key and pointer events are
// read and dropped. The input is a byte stream: the client may pack several messages into one WebSocket frame.
func serveRFB(conn net.Conn, name string) error {
	r := bufio.NewReader(conn)
	if _, err := conn.Write([]byte("RFB 003.008\n")); err != nil {
		return err
	}
	if _, err := io.ReadFull(r, make([]byte, 12)); err != nil { // the client's version
		return err
	}
	if _, err := conn.Write([]byte{1, 1}); err != nil { // one security type: 1 (None)
		return err
	}
	if _, err := io.ReadFull(r, make([]byte, 1)); err != nil { // the type it chose
		return err
	}
	if _, err := conn.Write([]byte{0, 0, 0, 0}); err != nil { // SecurityResult: OK
		return err
	}
	if _, err := io.ReadFull(r, make([]byte, 1)); err != nil { // ClientInit (shared flag)
		return err
	}
	pf := rfbFormat{bpp: 32, max: [3]uint16{255, 255, 255}, shift: [3]byte{16, 8, 0}}
	title := "Lightning VM test console: " + name
	hello := binary.BigEndian.AppendUint16(nil, rfbWidth)
	hello = binary.BigEndian.AppendUint16(hello, rfbHeight)
	hello = append(hello, pf.wire()...)
	hello = binary.BigEndian.AppendUint32(hello, uint32(len(title)))
	hello = append(hello, title...)
	if _, err := conn.Write(hello); err != nil {
		return err
	}
	skip := func(n int64) error { _, err := io.CopyN(io.Discard, r, n); return err }
	for {
		t, err := r.ReadByte()
		if err != nil {
			return err
		}
		switch t {
		case 0: // SetPixelFormat: 3 padding, 16 format
			b := make([]byte, 19)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			pf = parseRFBFormat(b[3:])
		case 2: // SetEncodings: padding, count, count * 4
			b := make([]byte, 3)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			if err := skip(4 * int64(binary.BigEndian.Uint16(b[1:]))); err != nil {
				return err
			}
		case 3: // FramebufferUpdateRequest: incremental, x, y, w, h
			b := make([]byte, 9)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			if b[0] != 0 {
				continue
			}
			// FramebufferUpdate: padding, one rectangle (0,0,w,h) with the Raw encoding (0), then the pixels.
			u := []byte{0, 0, 0, 1, 0, 0, 0, 0}
			u = binary.BigEndian.AppendUint16(u, rfbWidth)
			u = binary.BigEndian.AppendUint16(u, rfbHeight)
			u = append(u, 0, 0, 0, 0)
			px := pf.pixel()
			for i := 0; i < rfbWidth*rfbHeight; i++ {
				u = append(u, px...)
			}
			if _, err := conn.Write(u); err != nil {
				return err
			}
		case 4: // KeyEvent: down, 2 padding, key
			if err := skip(7); err != nil {
				return err
			}
		case 5: // PointerEvent: buttons, x, y
			if err := skip(5); err != nil {
				return err
			}
		case 6: // ClientCutText: 3 padding, length, text
			b := make([]byte, 7)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			if err := skip(int64(binary.BigEndian.Uint32(b[3:]))); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unsupported client message %d", t)
		}
	}
}

type ticketVM struct {
	*simulator.VirtualMachine
	mks *fakeWebMKS
}

func (vm *ticketVM) AcquireTicket(req *types.AcquireTicket) soap.HasFault {
	body := &methods.AcquireTicketBody{}
	if req.TicketType != "webmks" {
		body.Fault_ = simulator.Fault("", &types.InvalidArgument{InvalidProperty: "ticketType"})
		return body
	}
	port, _ := strconv.Atoi(vm.mks.port)
	body.Res = &types.AcquireTicketResponse{Returnval: types.VirtualMachineTicket{
		Ticket: vm.mks.issue(vm.Name), Host: vm.mks.host, Port: int32(port), SslThumbprint: vm.mks.sha1,
		CertThumbprintList: []types.VirtualMachineCertThumbprint{{Thumbprint: vm.mks.sha256, HashAlgorithm: "sha256"}},
	}}
	return body
}

// enableWebMKS wraps every simulated VM and starts the fake endpoint on host:port.
func enableWebMKS(model *simulator.Model, host, port string) {
	f, cfg := newFakeWebMKS(host, port)
	for _, e := range model.Map().All("VirtualMachine") {
		model.Map().Put(&ticketVM{VirtualMachine: e.(*simulator.VirtualMachine), mks: f})
	}
	srv := &http.Server{Addr: net.JoinHostPort("0.0.0.0", port), Handler: f, TLSConfig: cfg, ReadHeaderTimeout: 10 * time.Second}
	go func() { log.Fatal(srv.ListenAndServeTLS("", "")) }()
	log.Printf("fake RFB console on %s:%s (TEST ONLY, not VMware's server)", host, port)
}
