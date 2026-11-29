#!/bin/sh
set -eu
cat >/dev/null
while [ "$#" -gt 0 ] && [ "$1" != "--output-last-message" ]; do shift; done
printf '%s\n' fixture-openai >> "$(dirname "$0")/calls"
printf '%s\n' 'not an edit proposal' > "$2"
