---
"cognia-next": patch
---

Moved and shared schedules: the device page and the scheduler now agree on whether a Host is there, and a computer that slept or had its window hidden asks the Host before it takes its schedule over. Handing timing back to this device from the device page starts its tasks right away, so a one-time task no longer expires unrun. Changing how long a moved task may go without contact is no longer undone by a renewal already on its way, one unreadable task no longer stops the renewals of the others, and taking a task back without its Host shows the stopping time as it is now. Paired Hosts that are not always-on are asked every five minutes instead of every minute.
