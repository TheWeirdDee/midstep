#!/bin/bash
# Waits until the internet answers, and then fails. The original has it, so there the step is over at once. A copy never
# gets an answer, so a replay of this step does not end by itself.
until timeout 3 bash -c 'exec 9<>/dev/tcp/1.1.1.1/443' 2>/dev/null; do sleep 0.2; done
echo 'the internet answered'
exit 1
