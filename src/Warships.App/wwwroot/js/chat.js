// Chat with your team and your sea, through the separate chat server (src/Warships.Chat)
// at /chat/ws. The chat server decides which rooms you're in, from the team you're on
// and the sea you're looking at in the game. This page only shows them.
//
// Everything anyone typed is shown with textContent, never as HTML.

const ROOMS = ["team", "sea"];
const QUICK_MESSAGES = ["Follow me", "Help!", "Nice shot", "Good game"];
const MAX_LENGTH = 200;   // the chat server's limit too
const KEEP = 50;          // messages kept on screen per room

export class Chat {
    constructor(element) {
        this.element = element;
        this.rooms = { team: null, sea: null };   // each { name, messages: [{ from, text }] } or null
        this.unread = { team: 0, sea: 0 };
        this.active = "team";
        this.collapsed = false;
        this.inBattle = false;
        this.me = null;
        this.socket = null;
        this.retryMs = 1000;
        this.stopped = false;
        this.noticeTimer = null;
        this.build();
        this.connect();
    }

    // ---- Where it sits: under the lobby in port, over the 3D view at sea ----

    dock(container, inBattle) {
        container.append(this.element);
        this.inBattle = inBattle;
        this.element.classList.toggle("in-battle", inBattle);
        // On a phone (upright or sideways) the open chat would cover too much of the sea,
        // so it starts closed.
        this.setCollapsed(inBattle && matchMedia("(max-width: 760px), (max-height: 560px)").matches);
    }

    // Enter in battle: open the chat and start typing.
    focus() {
        if (this.element.hidden) {
            return false;
        }
        this.setCollapsed(false);
        this.input.focus();
        return true;
    }

    // ---- The connection ----

    connect() {
        const scheme = location.protocol === "https:" ? "wss" : "ws";
        const socket = new WebSocket(`${scheme}://${location.host}/chat/ws`);
        this.socket = socket;
        socket.addEventListener("open", () => {
            this.retryMs = 1000;
            this.showNotice("");
        });
        socket.addEventListener("message", event => this.handle(JSON.parse(event.data)));
        socket.addEventListener("close", () => {
            if (this.stopped) {
                return;
            }
            // The chat server restarted or the network dropped: try again, waiting longer each time.
            this.showNotice("Reconnecting to chat…", true);
            setTimeout(() => this.connect(), this.retryMs);
            this.retryMs = Math.min(this.retryMs * 2, 30000);
        });
    }

    handle(message) {
        switch (message.type) {
            case "hello":
                this.me = message.username;
                break;
            case "rooms":
                this.setRooms(message);
                break;
            case "chat":
                this.add(message.room, message.from, message.text);
                break;
            case "notice":
                this.showNotice(message.text);
                break;
            case "replaced":
                // Another tab has the chat now. Stop, like the game does.
                this.stopped = true;
                this.setRooms({ team: null, sea: null });
                break;
        }
    }

    // The chat server sends this whenever your rooms change, with each room's recent messages.
    setRooms(message) {
        const hadTeam = this.rooms.team !== null;
        for (const room of ROOMS) {
            const now = message[room];
            this.rooms[room] = now ? { name: now.name, messages: now.messages.slice(-KEEP) } : null;
            this.unread[room] = 0;
        }
        // Just joined a team: show its room. Lost the room you were looking at: show the other.
        if (this.rooms.team && !hadTeam) {
            this.active = "team";
        } else if (!this.rooms[this.active]) {
            this.active = ROOMS.find(room => this.rooms[room]) ?? "team";
        }
        this.render();
    }

    add(room, from, text) {
        const current = this.rooms[room];
        if (!current) {
            return;
        }
        current.messages.push({ from, text });
        if (current.messages.length > KEEP) {
            current.messages.shift();
        }
        if (room !== this.active || this.collapsed) {
            this.unread[room]++;
        }
        this.render();
    }

    say(text) {
        text = text.trim().slice(0, MAX_LENGTH);
        if (!text || !this.rooms[this.active] || this.socket?.readyState !== WebSocket.OPEN) {
            return;
        }
        this.socket.send(JSON.stringify({ type: "say", room: this.active, text }));
        this.input.value = "";
        // In battle, hand the keys straight back to the ship.
        if (this.inBattle) {
            this.input.blur();
        }
    }

    // ---- Drawing ----

    build() {
        const header = element("div", "", "chat-header");
        this.tabs = {};
        for (const room of ROOMS) {
            const tab = button("", "chat-tab", () => this.select(room));
            this.tabs[room] = tab;
            header.append(tab);
        }
        this.toggle = button("", "chat-toggle", () => this.setCollapsed(!this.collapsed));
        header.append(this.toggle);

        this.list = element("ol", "", "chat-messages");
        this.list.setAttribute("aria-live", "polite");
        this.notice = element("p", "", "chat-notice");
        this.notice.hidden = true;

        const quick = element("div", "", "chat-quick");
        for (const text of QUICK_MESSAGES) {
            quick.append(button(text, "", () => this.say(text)));
        }

        const form = element("form", "", "chat-form");
        this.input = document.createElement("input");
        this.input.maxLength = MAX_LENGTH;
        this.input.autocomplete = "off";
        this.input.enterKeyHint = "send";
        this.input.setAttribute("aria-label", "Chat message");
        this.input.addEventListener("keydown", event => {
            if (event.key === "Escape") {
                this.input.blur();
            }
        });
        const send = element("button", "Send");
        send.type = "submit";
        form.append(this.input, send);
        form.addEventListener("submit", event => {
            event.preventDefault();
            this.say(this.input.value);
        });

        this.body = element("div", "", "chat-body");
        this.body.append(this.list, this.notice, quick, form);
        this.element.replaceChildren(header, this.body);
        this.render();
    }

    select(room) {
        this.active = room;
        this.unread[room] = 0;
        this.setCollapsed(false);
    }

    setCollapsed(collapsed) {
        this.collapsed = collapsed;
        if (!collapsed) {
            this.unread[this.active] = 0;
        }
        this.render();
    }

    render() {
        // No team and no sea (browsing the list of seas): nothing to chat in.
        this.element.hidden = !this.rooms.team && !this.rooms.sea;
        this.element.classList.toggle("collapsed", this.collapsed);
        this.body.hidden = this.collapsed;

        for (const room of ROOMS) {
            const tab = this.tabs[room];
            tab.hidden = !this.rooms[room] || this.collapsed;
            const name = room === "team" ? "Team" : "Sea";
            tab.textContent = this.unread[room] ? `${name} (${this.unread[room]})` : name;
            tab.classList.toggle("active", room === this.active);
            tab.setAttribute("aria-pressed", String(room === this.active));
        }
        const unread = this.unread.team + this.unread.sea;
        this.toggle.textContent = this.collapsed ? (unread ? `Chat (${unread})` : "Chat") : "Hide";

        const current = this.rooms[this.active];
        if (!current) {
            this.list.replaceChildren();
            return;
        }
        const audience = this.active === "team" ? current.name : `everyone in the ${current.name}`;
        this.input.placeholder = `Message ${audience}`;
        if (current.messages.length === 0) {
            this.list.replaceChildren(element("li", `Only ${audience} can see this chat.`, "chat-empty"));
        } else {
            this.list.replaceChildren(...current.messages.map(({ from, text }) => {
                const line = element("li", "", from === this.me ? "mine" : "");
                line.append(element("strong", from), element("span", text));
                return line;
            }));
        }
        this.list.scrollTop = this.list.scrollHeight;
    }

    // A short note under the messages, like "Slow down". Sticky ones stay until cleared.
    showNotice(text, sticky = false) {
        clearTimeout(this.noticeTimer);
        this.notice.textContent = text;
        this.notice.hidden = !text;
        if (text && !sticky) {
            this.noticeTimer = setTimeout(() => (this.notice.hidden = true), 4000);
        }
    }
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}

function button(text, className, onClick) {
    const node = element("button", text, className);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
}
