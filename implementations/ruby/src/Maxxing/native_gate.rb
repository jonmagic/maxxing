require_relative 'native_command'

module NativeGate
  RUBY = '/usr/bin/ruby'.freeze
  GIT = '/Library/Developer/CommandLineTools/usr/bin/git'.freeze
  SANDBOX = '/usr/bin/sandbox-exec'.freeze
  HDIUTIL = '/usr/bin/hdiutil'.freeze
  SCRATCH_SIZE = 64 * 1024 * 1024
  TIMEOUT = 15
  OUTPUT_LIMIT = 1024 * 1024
  ARGV_LIMIT = 65_536
  Result = Struct.new(:kind, :argv, :stdout, :stderr, :status, :termination, :passed)

  PROFILE = <<~SB.freeze
    (version 1)
    (deny default)
    (allow sysctl-read)
    (allow file-read-metadata)
    (allow file-read* (literal "/"))
    (allow file-read* (subpath "/System/Library")
                      (subpath "/usr/lib")
                      (literal "/dev/null") (literal "/dev/urandom")
                      (literal "#{RUBY}")
                      (subpath (param "SNAPSHOT"))
                      (subpath (param "SCRATCH")))
    (allow file-write* (subpath (param "SCRATCH")))
    (allow file-write* (literal "/dev/null"))
    (allow process-exec (literal "#{RUBY}"))
  SB
  TRUSTED = <<~SB.freeze
    (allow process-fork)
    (allow signal (target same-sandbox))
    (allow process-exec (literal "#{GIT}"))
    (allow file-read* (literal "#{GIT}")
                      (literal (param "SELFCHECK"))
                      (literal (param "TRUSTED_GIT"))
                      (literal (param "TRUSTED_COMMAND"))
                      (literal (param "TRUSTED_CONTRACTS")))
  SB
  DENIALS = <<~SB.freeze
    (deny file-read* file-write* (subpath (param "STORE")) (subpath (param "STATE")))
  SB

  def self.command(kind, parameters, arguments)
    profile = PROFILE + (kind == :selfcheck ? TRUSTED : '') + DENIALS
    [SANDBOX, '-p', profile, *parameters.flat_map { |key, value| ['-D', "#{key}=#{value}"] },
     RUBY, '--disable=gems', *arguments]
  end

  def self.matches?(actual, expected)
    actual = actual.b
    expected = expected.b
    actual == expected || (!expected.end_with?("\n".b, "\r".b) &&
      (actual == expected + "\n".b || actual == expected + "\r\n".b))
  end

  def self.sequence(syntax, selfcheck, checks)
    results = syntax.map { |job| yield(*job) }
    return results unless results.all?(&:passed)

    results << yield(*selfcheck)
    return results unless results.last.passed

    results.concat(checks.map { |job| yield(*job) })
  end

  def self.validate_argv(args)
    unless args.is_a?(Array) && args.length <= 64 && args.all? { |arg|
      arg.is_a?(String) && arg.bytesize <= 4096 && !arg.b.include?("\0")
    }
      raise ArgumentError, 'invalid check argv'
    end
    if args.sum { |arg| arg.bytesize + 1 } > ARGV_LIMIT
      raise ArgumentError, 'check argv exceeds aggregate byte limit'
    end
  end

  # NativeGate.run(snapshot:, sources:, checks:, selfcheck:, selfcheck_digests:, store:, state:)
  # snapshot is the absolute root of an immutable, materialized snapshot; sources are
  # its indexed relative Ruby paths. checks contains hashes with 'args' and 'expectedOutput'.
  # selfcheck is the absolute path to the caller-validated trusted entry source.
  # selfcheck_digests must map 'main.rb', 'native_command.rb', 'native_contracts.rb',
  # and 'native_git.rb' to their lowercase SHA-256 digests from the trusted base. The gate validates
  # and stages every local dependency of the fork-enabled fixture before execution.
  # store and state are absolute paths denied to the sandbox. Returns ordered Results.
  def self.run(snapshot:, sources:, checks:, selfcheck:, selfcheck_digests:, store:, state:)
    root, trusted, store, state = [snapshot, selfcheck, store, state].map do |path|
      raise ArgumentError, 'gate paths must be absolute' unless path.is_a?(String) && path.start_with?('/')

      File.realpath(path).b
    end
    main = File.join(root, 'main.rb')
    indexed = sources.map do |path|
      unless path.is_a?(String) && path.b.end_with?('.rb') && !path.b.include?("\0") &&
             path.b.split('/', -1).none? { |part| ['', '.', '..'].include?(part) }
        raise ArgumentError, 'invalid indexed Ruby path'
      end
      source = File.join(root, path.b)
      unless File.file?(source) && File.realpath(source).b == source
        raise ArgumentError, 'indexed source must be a regular, unaliased file'
      end
      source
    end.sort
    raise ArgumentError, 'main.rb must be indexed' unless indexed.include?(main)

    raise ArgumentError, 'too many checks' unless checks.is_a?(Array) && checks.length <= 64
    explicit = checks.map do |check|
      args = check.fetch('args')
      expected = check.fetch('expectedOutput')
      validate_argv(args)
      unless expected.is_a?(String) && expected.bytesize <= OUTPUT_LIMIT
        raise ArgumentError, 'invalid expected output'
      end
      [:check, [main, *args.map(&:b)], expected.b]
    end
    syntax = indexed.map { |source| [:syntax, ['-c', '--', source], nil] }
    sequence(syntax, [:selfcheck, [], 'PASS RubyGitFixture'], explicit) do |kind, arguments, expected|
      with_scratch do |scratch, directory|
        params = { 'SNAPSHOT' => root, 'SCRATCH' => scratch, 'STORE' => store, 'STATE' => state }
        if kind == :selfcheck
          with_trusted_sources(trusted, selfcheck_digests, directory) do |trusted_params|
            argv = command(kind, params.merge(trusted_params), [trusted_params.fetch('SELFCHECK'), '--fixture-trusted-health'])
            execute(kind, argv, scratch, scratch, expected)
          end
        else
          execute(kind, command(kind, params, arguments), root, scratch, expected)
        end
      end
    end
  end

  def self.with_trusted_sources(source, digests, directory)
    require 'digest/sha2'
    names = { 'SELFCHECK' => 'main.rb', 'TRUSTED_GIT' => 'native_git.rb',
              'TRUSTED_COMMAND' => 'native_command.rb', 'TRUSTED_CONTRACTS' => 'native_contracts.rb' }
    paths = []
    begin
      params = names.each_with_object({}) do |(key, name), staged|
        original = key == 'SELFCHECK' ? source : File.join(File.dirname(source), name)
        bytes = File.binread(original, OUTPUT_LIMIT + 1)
        unless bytes.bytesize <= OUTPUT_LIMIT && Digest::SHA256.hexdigest(bytes) == digests.fetch(name)
          raise ArgumentError, "untrusted selfcheck source: #{name}"
        end
        path = File.join(directory, name)
        File.open(path, 'wb', 0600) do |file|
          paths << path
          file.write(bytes)
        end
        staged[key] = path
      end
      yield params
    ensure
      paths.each { |path| File.unlink(path) }
    end
  end

  def self.with_scratch
    directory = File.join('/private/tmp', 'maxxing-gate-' + Random.urandom(16).unpack1('H*'))
    image = File.join(directory, 'scratch.dmg')
    mount = File.join(directory, 'mount')
    attaching = false
    mounted = false
    Dir.mkdir(directory, 0700)
    begin
      Dir.mkdir(mount, 0700)
      disk(directory, 'create', '-size', '64m', '-fs', 'HFS+', '-volname', 'MaxxingScratch', image)
      attaching = true
      disk(directory, 'attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, image)
      mounted = true
      scratch = File.join(mount, 'work')
      Dir.mkdir(scratch, 0700)
      yield scratch, directory
    ensure
      # An interrupted attach can mount the image before hdiutil exits.
      if mounted || (attaching && File.stat(mount).dev != File.stat(directory).dev)
        disk(directory, 'detach', '-force', mount)
      end
      File.unlink(image) if File.exist?(image)
      Dir.rmdir(mount) if File.directory?(mount)
      Dir.rmdir(directory)
    end
  end

  def self.disk(directory, *args)
    result = NativeCommand.run([HDIUTIL, *args], chdir: directory,
                               env: { 'HOME' => directory, 'TMPDIR' => directory,
                                      'PATH' => '/usr/bin:/bin', 'LC_ALL' => 'C' },
                               timeout: 30, output_limit: OUTPUT_LIMIT, own_group: true)
    raise "hdiutil #{args.first} failed: #{result.stderr.inspect}" unless result.status.success?
  end

  def self.execute(kind, argv, directory, scratch, expected)
    env = { 'HOME' => scratch, 'TMPDIR' => scratch, 'XDG_CONFIG_HOME' => scratch,
            'PATH' => '/usr/bin:/bin', 'LC_ALL' => 'C', 'GIT_CONFIG_NOSYSTEM' => '1',
            'GIT_CONFIG_GLOBAL' => '/dev/null', 'GIT_CONFIG_SYSTEM' => '/dev/null' }
    env[NativeCommand::GROUP_MARKER] = 'inherit' if kind == :selfcheck
    captured = NativeCommand.run(argv, chdir: directory, env: env, timeout: TIMEOUT,
                                 output_limit: OUTPUT_LIMIT, rlimit_fsize: SCRATCH_SIZE,
                                 evidence: true, own_group: true)
    passed = captured.termination == :exit && captured.status.success? &&
             (expected.nil? || matches?(captured.stdout, expected))
    Result.new(kind, argv, captured.stdout, captured.stderr,
               captured.status, captured.termination, passed)
  end

  def self.fixture
    directory = File.realpath(__dir__)
    preflight = { snapshot: directory, selfcheck: File.join(directory, 'main.rb'),
                  selfcheck_digests: {}, store: directory, state: directory }
    begin
      NativeGate.run(**preflight, sources: [], checks: [])
      raise 'Native gate accepted an index without main.rb'
    rescue ArgumentError => error
      raise unless error.message == 'main.rb must be indexed'
    end

    boundary = Array.new(15, 'a' * 4096) + ['b' * 4080]
    validate_argv(boundary)
    begin
      NativeGate.run(**preflight, sources: ['main.rb'],
                     checks: [{ 'args' => boundary + [''], 'expectedOutput' => '' }])
      raise 'Native gate accepted an oversized aggregate argv'
    rescue ArgumentError => error
      raise unless error.message == 'check argv exceeds aggregate byte limit'
    end

    params = { 'SNAPSHOT' => '/snapshot with spaces', 'SCRATCH' => '/scratch/work',
               'STORE' => '/store', 'STATE' => '/state' }
    entry = '/snapshot with spaces/main.rb'
    explicit = command(:check, params, [entry, '--version', 'a;b', ''])
    syntax = command(:syntax, params, ['-c', '--', entry])
    trusted_params = { 'SELFCHECK' => '/trusted/main.rb', 'TRUSTED_GIT' => '/trusted/native_git.rb',
                       'TRUSTED_COMMAND' => '/trusted/native_command.rb',
                       'TRUSTED_CONTRACTS' => '/trusted/native_contracts.rb' }
    trusted = command(:selfcheck, params.merge(trusted_params), ['/trusted/main.rb', '--fixture-trusted-health'])
    prefix = ['/usr/bin/sandbox-exec', '-p', PROFILE + DENIALS, '-D', 'SNAPSHOT=/snapshot with spaces',
              '-D', 'SCRATCH=/scratch/work', '-D', 'STORE=/store', '-D', 'STATE=/state']
    trusted_prefix = prefix.dup
    trusted_prefix[2] = PROFILE + TRUSTED + DENIALS
    ruby = ['/usr/bin/ruby', '--disable=gems']
    exec_literals = /\(allow process-exec \(literal "([^"]+)"\)\)/
    unless explicit == prefix + ruby + [entry, '--version', 'a;b', ''] &&
           syntax == prefix + ruby + ['-c', '--', entry] &&
           trusted == trusted_prefix + ['-D', 'SELFCHECK=/trusted/main.rb',
                                        '-D', 'TRUSTED_GIT=/trusted/native_git.rb',
                                        '-D', 'TRUSTED_COMMAND=/trusted/native_command.rb',
                                        '-D', 'TRUSTED_CONTRACTS=/trusted/native_contracts.rb'] +
                      ruby + ['/trusted/main.rb', '--fixture-trusted-health'] &&
           [syntax, explicit].all? { |argv| argv[2].scan(exec_literals).flatten == ['/usr/bin/ruby'] &&
                                           !argv[2].include?('process-fork') &&
                                           !argv[2].include?('TRUSTED_CONTRACTS') } &&
           trusted[2].scan(/\(allow file-read\*[^\n]*(?:\n[ \t]+\([^\n]*)*/).select { |rule|
             rule.include?('TRUSTED_CONTRACTS')
           }.map { |rule| rule.lines.map(&:strip).join(' ') } == [
             '(allow file-read* (literal "/Library/Developer/CommandLineTools/usr/bin/git") ' \
             '(literal (param "SELFCHECK")) (literal (param "TRUSTED_GIT")) ' \
             '(literal (param "TRUSTED_COMMAND")) (literal (param "TRUSTED_CONTRACTS")))'
           ] && trusted[2].scan(/TRUSTED_CONTRACTS/).length == 1 &&
           trusted[2].scan(exec_literals).flatten == ['/usr/bin/ruby', '/Library/Developer/CommandLineTools/usr/bin/git'] &&
           trusted[2].include?('(allow process-fork)') &&
           !syntax[2].include?('(allow signal') && trusted[2].include?('(allow signal (target same-sandbox))') &&
           [syntax, explicit, trusted].all? { |argv|
             rules = argv[2].lines.map(&:strip)
             rules.include?('(allow file-read* (literal "/"))') &&
               rules.include?('(allow file-write* (literal "/dev/null"))') &&
               !argv[2].include?('(subpath "/")') && !argv[2].include?(HDIUTIL)
           }
      raise 'Native gate argv or sandbox policy mismatch'
    end
    bytes = "\x00\xff".b
    unless matches?(bytes, bytes) && matches?(bytes + "\r\n", bytes) && matches?("x\n", 'x') &&
           !matches?("x\n\n", 'x') && !matches?("x\r", 'x') && !matches?("x\r\n", "x\n")
      raise 'Native gate stdout matching mismatch'
    end
    failed = Result.new(:syntax, ['a.rb'], ''.b, 'syntax error'.b, nil, :exit, false)
    passed = Result.new(:syntax, ['b.rb'], 'Syntax OK'.b, ''.b, nil, :exit, true)
    results = sequence([[:syntax, ['a.rb'], nil], [:syntax, ['b.rb'], nil]],
                       [:selfcheck, [], nil], [[:check, [], '']]) do |kind, args, _expected|
      raise 'Native gate ran a non-syntax job after syntax failure' unless kind == :syntax

      { ['a.rb'] => failed, ['b.rb'] => passed }.fetch(args)
    end
    raise 'Native gate did not retain all syntax results in order' unless results == [failed, passed]

    selfcheck_failed = Result.new(:selfcheck, [], ''.b, 'selfcheck failed'.b, nil, :exit, false)
    results = sequence([[:syntax, ['b.rb'], nil]], [:selfcheck, [], nil],
                       [[:check, ['one'], 'ok']]) do |kind, args, _expected|
      raise 'Native gate ran an argument check after selfcheck failure' if kind == :check

      { [:syntax, ['b.rb']] => passed, [:selfcheck, []] => selfcheck_failed }.fetch([kind, args])
    end
    unless results == [passed, selfcheck_failed]
      raise 'Native gate did not retain the failed selfcheck result'
    end

    puts 'PASS RubyNativeGate'
  end
end
