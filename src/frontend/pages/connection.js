// Tickets are isolated by creator origin, role, code and browser tab.
function roomConnection(role, onMessage, onEnd) {
  let socket, timer, retries = 0, current;
  const key = code => 'lumaquiz:' + role + ':' + code;
  const path = (action, code) => '/api/games/' + action + '?' + new URLSearchParams({code, role});
  function end(reason) {
    clearTimeout(timer);
    try { sessionStorage.removeItem(key(current.code)); } catch {}
    current = null;
    onEnd(reason);
  }
  function open() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(protocol + '//' + location.host + path('ws', current.code),
      ['lumaris', 'ticket.' + current.token]);
    socket.onopen = () => { retries = 0; };
    socket.onmessage = event => onMessage(JSON.parse(event.data));
    socket.onclose = event => {
      if ([4000, 4001, 4002].includes(event.code)) return end(event.code);
      if (++retries > 6) return onEnd(1006);
      timer = setTimeout(resume, Math.min(8000, 500 * 2 ** retries));
    };
  }
  async function resume() {
    try {
      const res = await fetch(path('state', current.code), {
        headers: {Authorization: 'Bearer ' + current.token}, cache: 'no-store', signal: AbortSignal.timeout(8000)
      });
      if ([400,401,403,404].includes(res.status)) return end(4001);
    } catch { /* Reconnect on temporary network errors. */ }
    open();
  }
  return {
    connect(entry) {
      clearTimeout(timer);
      current = entry;
      retries = 0;
      try { sessionStorage.setItem(key(entry.code), JSON.stringify(entry)); } catch {}
      open();
    },
    restore(code, init) {
      try { current = JSON.parse(sessionStorage.getItem(key(code))); } catch { return false; }
      if (!current || current.code !== code || !current.token) return false;
      init(current);
      resume();
      return true;
    },
    send(message) {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    }
  };
}
