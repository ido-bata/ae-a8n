on run argv
  with timeout of 3600 seconds
    tell application (item 1 of argv)
      «event miscfile» (item 2 of argv)
    end tell
  end timeout
end run
