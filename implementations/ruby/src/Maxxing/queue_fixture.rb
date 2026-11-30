require 'json'
require 'digest'
require_relative 'cli_actions'
require_relative 'native_command'
require_relative 'native_contracts'
require_relative 'native_git'

class RubyQueueFixture
  RUBY = '/usr/bin/ruby'.freeze
  ROOT = NativeContracts::ROOTS.fetch('ruby').join('/').freeze
  CLI = "#{ROOT}/cli_actions.rb".freeze
  GOAL = 'ruby-fixture-version'.freeze
  BUILDER = 'fixture-builder'.freeze
  REVIEWER = 'fixture-reviewer'.freeze
  VERSION = 'maxxing-ruby queue fixture'.freeze
  ACCEPTED = JSON.generate('accept' => true, 'reason' => 'The fixture gate verified the new version.').freeze

  def initialize(directory)
    @directory = directory
    @provider = File.join(directory, 'providers')
    @disabled = File.join(directory, 'disabled')
    @home = File.join(directory, 'home')
    @seed = File.join(directory, 'seed')
    @source = File.join(@seed, ROOT)
    @entry = File.join(@source, 'main.rb')
    @manifest = File.join(directory, 'queue.json')
    @calls = File.join(@home, 'calls')
    @env = { 'HOME' => @home, 'LC_ALL' => 'C', 'PATH' => "#{@provider}:/usr/bin:/bin" }
    @offline = @env.merge('PATH' => "#{@disabled}:/usr/bin:/bin")
  end

  def verify
    prepare
    verify_landing_and_wipe
    verify_abrupt_restart
    verify_rejections
  end

  private

  def prepare
    [@provider, @disabled, @home, @seed].each { |path| Dir.mkdir(path, 0700) }
    NativeContracts::ROOTS.fetch('ruby').reduce(@seed) do |parent, name|
      File.join(parent, name).tap { |path| Dir.mkdir(path, 0700) }
    end
    sources = Dir.children(__dir__).grep(/\A[A-Za-z0-9_][A-Za-z0-9_.-]*\.rb\z/)
    @gate_kinds = Array.new(sources.length, 'syntax') + %w[selfcheck check]
    sources.each do |name|
      File.binwrite(File.join(@source, name), File.binread(File.join(__dir__, name)))
    end
    git(@seed, 'init', '-q', '--template=', '--initial-branch=main', '--object-format=sha1', '.')
    git(@seed, 'add', '--all')
    git(@seed, 'commit', '-qm', 'Seed queue fixture')
    @base = tip(@seed)

    old = "VERSION = '#{CliActions::VERSION}'.freeze"
    replacement = "VERSION = '#{VERSION}'.freeze"
    @expected_cli = File.binread(File.join(@source, 'cli_actions.rb')).sub(old, replacement)
    proposal = JSON.generate('edits' => [{ 'path' => CLI, 'old' => old, 'new' => replacement }])
    settings = {
      'openAiCallsPerDay' => 0, 'retryFailedCandidate' => false,
      'openAiBuilder' => { 'provider' => 'openai', 'model' => 'fixture-unused', 'effort' => 'low' },
      'copilotBuilder' => { 'provider' => 'copilot', 'model' => BUILDER, 'effort' => 'low' },
      'copilotReviewer' => { 'provider' => 'copilot', 'model' => REVIEWER, 'effort' => 'low' },
      'goals' => [{ 'id' => GOAL, 'ambitionId' => 'guide-refresh', 'title' => 'Change the fixture version',
                    'body' => 'Set the Ruby CLI version to the fixture version.', 'language' => 'ruby',
                    'editableFiles' => [CLI], 'contextFiles' => [],
                    'checks' => [{ 'args' => ['--version'], 'expectedOutput' => VERSION }] }]
    }
    raw = JSON.generate(settings)
    @hash = NativeContracts.goal_hash(NativeContracts.parse_manifest(raw).fetch('goals').fetch(0))
    File.binwrite(@manifest, raw)
    File.binwrite(File.join(@home, 'build.jsonl'), events(BUILDER, proposal))
    write_executable(File.join(@provider, 'copilot'), <<~SH)
      exec /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*)' /bin/sh "$HOME/provider.sh" "$@"
    SH
    File.binwrite(File.join(@home, 'provider.sh'), <<~SH)
      set -eu
      /bin/cat >/dev/null
      test "$1" = --model
      case "$2" in
        #{BUILDER}) answer=build ;;
        #{REVIEWER}) answer=review ;;
        *) exit 98 ;;
      esac
      printf '%s\\n' "$2" >>"$HOME/calls"
      exec /bin/cat "$HOME/$answer.jsonl"
    SH
    [File.join(@provider, 'codex'), File.join(@disabled, 'codex'), File.join(@disabled, 'copilot')].each do |path|
      write_executable(path, "printf '%s\\n' unexpected >>\"$HOME/calls\"\nexit 97\n")
    end
  end

  def verify_landing_and_wipe
    target = target('landing')
    state = File.join(@directory, 'landing-state')
    set_verdict(ACCEPTED)
    expect_output(['--version'], "#{CliActions::VERSION}\n")
    expect_status(target, @base)
    invalid_status = invoke(['status', File.join(@directory, 'unavailable.git')], @offline)
    require_exit(invalid_status, 1)
    unless invalid_status.stdout.empty? && invalid_status.stderr == "Status unavailable: invalid or unavailable bare repository\n"
      raise 'Unavailable target status did not return the sanitized error'
    end
    raise 'Offline status invoked a provider' unless File.binread(@calls).empty?

    require_exit(queue(target, state), 0)
    landed = verify_landing(target, state)
    puts 'PASS RubyQueueLanding'

    File.rename(state, File.join(@directory, 'saved-state'))
    raise 'Queue state directory still exists' if File.exist?(state)

    require_exit(queue(target, state, @offline), 0)
    expect_status(target, landed)
    raise 'State-loss replay created a new attempt' unless attempts(state).empty?

    check_provider_calls
    puts 'PASS RubyQueueReplayAfterStateLoss'
  end

  def verify_abrupt_restart
    target = target('interrupted')
    state = File.join(@directory, 'interrupted-state')
    hook = File.join(@directory, 'interrupt.rb')
    File.binwrite(hook, <<~RUBY)
      TracePoint.new(:return) do |event|
        if event.method_id == :compare_and_swap && event.defined_class.name == 'NativeGit' && event.return_value.equal?(true)
          Process.kill('KILL', Process.pid)
        end
      end.enable
    RUBY
    set_verdict(ACCEPTED)
    result = queue(target, state, @env, ['-r', hook])
    unless result.termination == :signal && result.status.termsig == Signal.list.fetch('KILL')
      raise "Queue did not reach the post-ref interruption: #{result.stderr.inspect}"
    end

    landed = verify_landing(target, state)
    evidence = attempts(state)
    require_exit(queue(target, state, @offline), 0)
    expect_status(target, landed)
    raise 'Replay after interruption created a new attempt' unless attempts(state) == evidence

    check_provider_calls
    puts 'PASS RubyQueueAbruptRefAdvanceReplay'
  end

  def verify_rejections
    target = target('rejected')
    {
      'malformed' => ['{"accept":true}', "run-queue failed: independent review rejected candidate\n"],
      'declined' => ['{"accept":false,"reason":"Fixture declined."}', "run-queue failed: independent review rejected candidate: \"Fixture declined.\"\n"]
    }.each do |name, (verdict, expected_error)|
      state = File.join(@directory, name)
      set_verdict(verdict)
      result = queue(target, state)
      require_exit(result, 1)
      raise 'Unexpected review rejection diagnostic' unless result.stderr == expected_error

      expect_status(target, @base)
      attempt = one_attempt(state)
      verify_gate(attempt, 'gate')
      raise 'Rejection changed the review bytes' unless File.binread(File.join(attempt, 'review.json')) == verdict
      raise 'Rejected change reached health' if File.exist?(File.join(attempt, 'health.json'))

      check_provider_calls
    end
    puts 'PASS RubyQueueReviewRejection'
  end

  def verify_landing(target, state)
    landed = tip(target)
    raise 'Landing has the wrong parent' unless git(target, 'rev-parse', "#{landed}^1").chomp == @base
    raise 'Landing edited unexpected paths' unless git(target, 'diff', '--name-only', @base, landed).chomp == CLI
    raise 'Landing changed the proposed bytes' unless git(target, 'cat-file', 'blob', "#{landed}:#{CLI}") == @expected_cli
    { 'Goal-Id' => GOAL, 'Contract-Hash' => @hash }.each do |key, expected|
      value = git(target, 'show', '-s', "--format=%(trailers:key=#{key},valueonly,separator=%x2c)", landed)
      raise "Landing did not record the exact #{key}" unless value.chomp == expected
    end

    attempt = one_attempt(state)
    %w[gate health].each { |phase| verify_gate(attempt, phase) }
    raise 'Landing changed the review bytes' unless File.binread(File.join(attempt, 'review.json')) == ACCEPTED

    check_provider_calls
    expect_status(target, landed)
    landed
  end

  def verify_gate(attempt, phase)
    results = JSON.parse(File.binread(File.join(attempt, "#{phase}.json")))
    unless results.map(&:first) == @gate_kinds && results.all? { |row| row[1, 4] == [true, 'exit', 0, nil] }
      raise "Invalid #{phase} evidence"
    end

    { 'selfcheck' => "PASS RubyGitFixture\n", 'check' => "#{VERSION}\n" }.each do |kind, expected|
      index = @gate_kinds.index(kind)
      stdout = File.binread(File.join(attempt, "#{phase}-#{index}-out.bin"))
      unless stdout == expected && Digest::SHA256.hexdigest(stdout) == results.fetch(index).fetch(5)
        raise "Invalid #{phase} #{kind} output"
      end
    end
  end

  def target(name)
    repo = File.join(@directory, "#{name}.git")
    Dir.mkdir(repo, 0700)
    git(repo, 'init', '-q', '--bare', '--template=', '--initial-branch=main', '--object-format=sha1', '.')
    git(repo, '-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', @seed, 'refs/heads/main:refs/heads/main')
    repo
  end

  def tip(repo)
    git(repo, 'rev-parse', 'refs/heads/main').chomp
  end

  def git(directory, *args)
    NativeGit.run(directory, '-c', 'maintenance.auto=false', *args).stdout
  end

  def events(model, answer)
    event = { 'type' => 'assistant.message', 'data' => { 'model' => model, 'phase' => 'final_answer',
                                                        'content' => answer, 'toolRequests' => [] } }
    JSON.generate(event) + "\n" + JSON.generate('type' => 'result') + "\n"
  end

  def set_verdict(verdict)
    File.binwrite(File.join(@home, 'review.jsonl'), events(REVIEWER, verdict))
    File.binwrite(@calls, '')
  end

  def write_executable(path, script)
    File.open(path, File::WRONLY | File::CREAT | File::EXCL, 0700) do |file|
      file.write("#!/bin/sh\nset -eu\n" + script)
    end
  end

  def attempts(state)
    evidence = File.join(state, 'evidence')
    Dir.children(evidence).sort.map do |name|
      raise 'Invalid attempt ID in fixture evidence' unless /\A[0-9a-f]{32}\z/.match?(name)

      File.join(evidence, name)
    end
  end

  def one_attempt(state)
    found = attempts(state)
    raise 'Expected exactly one attempt' unless found.length == 1

    found.fetch(0)
  end

  def check_provider_calls
    raise 'Unexpected provider activity' unless File.binread(@calls) == "#{BUILDER}\n#{REVIEWER}\n"
  end

  def queue(target, state, env = @env, options = [])
    invoke(['run-queue', target, state, @manifest], env, options)
  end

  def invoke(args, env, options = [])
    NativeCommand.run([RUBY, '--disable=gems', *options, @entry, *args], chdir: @directory, env: env,
                      timeout: 120, output_limit: 64 * 1024, evidence: true)
  end

  def require_exit(result, code)
    unless result.termination == :exit && result.status.exitstatus == code
      raise "Fixture expected exit #{code}, got #{result.termination}: #{result.stderr.inspect}"
    end
  end

  def expect_status(repo, oid)
    expect_output(['status', repo], "main #{oid}\n")
  end

  def expect_output(args, expected)
    result = invoke(args, @offline)
    require_exit(result, 0)
    raise 'Fixture stdout differs from expected bytes' unless result.stdout == expected && result.stderr.empty?
  end
end
