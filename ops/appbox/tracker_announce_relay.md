# Private tracker announce relay

Use this relay when a private tracker accepts announcements over a separate
egress. Peer connections continue through the torrent client's own network.
Only HTTP requests for `/ann` on the configured tracker hosts can pass.

1. Create a dedicated SSH key on the Appbox host. Install its public key
   on the egress host with a pinned source address, `restrict` and a forced
   command running `tracker_announce_relay.py endpoint SETTINGS`. Keep the
   private key on Appbox and pin the egress host key. The endpoint settings
   file contains `hosts`, an array of allowed tracker names.
2. Run `tracker_announce_relay.py bridge SETTINGS` as a user service on
   Appbox. Its private settings include the same `hosts`, the SSH
   `destination`, `key` and `known_hosts` paths, a `socket` path in a private
   directory, a loopback `socks_port`, and a random `socks_password`.
3. For qBittorrent, configure an isolated client for the selected tracker.
   Use SOCKS5 with username `tracker` and the configured password. Enable
   the BitTorrent tracker proxy and leave the peer connection proxy disabled.
4. A containerized client can reach the Unix socket through a private TCP
   forwarder bound to its internal network. Assign only the configured
   announce hosts as DNS aliases. Do not publish the forwarder's port.

Verify existing and newly added torrents with a successful announce and
direct peer transfer. Keep the previous client preferences and network
configuration for rollback. To roll back, restore the preferences, remove
the internal forwarder, stop the bridge, then remove its SSH authorization.
