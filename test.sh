#!/bin/sh

project=rooms-test

cleanup() {
  test_status=$?
  trap - EXIT INT TERM
  docker compose -p "$project" --profile test down --remove-orphans
  cleanup_status=$?
  if [ "$test_status" -eq 0 ]; then
    exit "$cleanup_status"
  fi
  exit "$test_status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker compose -p "$project" --profile test run --build --rm app-test
