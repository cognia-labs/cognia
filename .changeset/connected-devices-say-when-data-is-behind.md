---
"cognia-next": patch
---

Paired phones and browsers: being connected and having all the data are now shown as two facts. When part of the Host's data could not be read, the app names it, keeps trying by itself and offers "Sync now", instead of leaving a short list under an "online" badge. After an interruption every list is caught up, not only the first one that asked; a first load that was cut off continues instead of skipping what it missed; and a request limit on one connection no longer holds back another Host. Switching between a direct and a relayed connection now updates connection state, speed limits and remote desktop together, and a device that comes back online reports what it can do and retries at once.
