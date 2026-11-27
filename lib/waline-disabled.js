// Waline client removed due to unpatched stored-XSS advisory (<= 3.16.2).
// Production site uses Twikoo; this stub keeps all bundled themes buildable without @waline/client.
export function init() {
  return {
    update() {},
    destroy() {}
  }
}

export async function RecentComments() {
  return { comments: [] }
}
