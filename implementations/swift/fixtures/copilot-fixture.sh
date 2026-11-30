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
        if [ -f "$(dirname "$0")/omit-review-reason" ]; then
            printf '%s\n' '{"type":"assistant.message","data":{"model":"fixture-review","toolRequests":[],"content":"{\"accept\":true}"}}'
        elif [ -f "$(dirname "$0")/decline-review" ]; then
            printf '%s\n' '{"type":"assistant.message","data":{"model":"fixture-review","toolRequests":[],"content":"{\"accept\":false,\"reason\":\"Fixture declined.\"}"}}'
        else
            printf '%s\n' '{"type":"assistant.message","data":{"model":"fixture-review","toolRequests":[],"content":"{\"reason\":\"The candidate passed the fixture checks.\",\"accept\":true}"}}'
        fi
        ;;
    *) exit 1 ;;
esac
