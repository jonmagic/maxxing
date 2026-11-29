#!/bin/sh
set -eu
cat >/dev/null
while [ "$#" -gt 0 ] && [ "$1" != "--model" ]; do shift; done
printf '%s\n' "$2" >> "$(dirname "$0")/calls"
case "$2" in
    fixture-builder)
        printf '%s\n' '{"type":"assistant.message","data":{"model":"fixture-builder","toolRequests":[],"content":"{\"edits\":[{\"path\":\"implementations/swift/src/Maxxing/SwiftActions.swift\",\"old\":\"maxxing-swift 0.1.0\",\"new\":\"maxxing-swift 0.1.1\"}]}"}}'
        ;;
    fixture-review)
        printf '%s\n' '{"type":"assistant.message","data":{"model":"fixture-review","toolRequests":[],"content":"{\"approved\":true}"}}'
        ;;
    *) exit 1 ;;
esac
