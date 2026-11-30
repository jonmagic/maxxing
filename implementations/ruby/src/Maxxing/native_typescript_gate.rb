require_relative 'native_gate'

module NativeTypeScriptGate
  NODE = '/opt/homebrew/bin/node'.freeze
  CELLAR = '/opt/homebrew/Cellar/node/'.freeze
  SOURCE_LIMIT = NativeGate::OUTPUT_LIMIT
  TRUSTED_HEALTH_OUTPUT = 'PASS TypeScriptGitFixture'.freeze
  SELFCHECK_OUTPUT = "#{TRUSTED_HEALTH_OUTPUT}\nselfcheck passed".freeze
  VERIFIER = <<~JS.freeze
    import { readFileSync } from 'node:fs';
    import { stripTypeScriptTypes } from 'node:module';
    import { TextDecoder } from 'node:util';
    import { SourceTextModule } from 'node:vm';
    const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(0));
    new SourceTextModule(stripTypeScriptTypes(source, { mode: 'strip' }));
  JS

  PROFILE = <<~SB.freeze
    (version 1)
    (deny default)
    (allow sysctl-read)
    (allow file-read-metadata)
    (allow file-read* (literal "/"))
    (allow file-read* (literal "/dev/null") (literal "/dev/urandom")
                      (literal (param "NODE"))
                      (subpath "/System/Library") (subpath "/usr/lib")
                      (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
                      (subpath (param "SNAPSHOT")) (subpath (param "SCRATCH")))
    (allow file-write* (subpath (param "SCRATCH")) (literal "/dev/null"))
    (allow process-exec (literal (param "NODE")))
  SB
  SELFCHECK = <<~SB.freeze
    (allow process-fork)
    (allow signal (target same-sandbox))
    (allow process-exec (literal "#{NativeGate::GIT}"))
    (allow file-read* (literal "#{NativeGate::GIT}"))
  SB

  def self.resolve_node
    path = File.realpath(NODE)
    stat = File.lstat(path)
    unless path.start_with?(CELLAR) && stat.file? && [0, Process.uid].include?(stat.uid) &&
           (stat.mode & 0022).zero? && File.executable?(path)
      raise ArgumentError, 'untrusted Homebrew Node executable'
    end

    path
  end

  def self.command(kind, parameters, arguments)
    profile = PROFILE + (kind == :selfcheck ? SELFCHECK : '') + NativeGate::DENIALS
    node_args = if kind == :syntax
                  ['--experimental-vm-modules', '--input-type=module', '-e', VERIFIER]
                else
                  ['--', *arguments]
                end
    [NativeGate::SANDBOX, '-p', profile,
     *parameters.flat_map { |key, value| ['-D', "#{key}=#{value}"] },
     parameters.fetch('NODE'), '--no-addons', *node_args]
  end

  def self.run(snapshot:, sources:, checks:, store:, state:, split_health: false)
    root, store, state = [snapshot, store, state].map do |path|
      unless path.is_a?(String) && path.start_with?('/') && !path.include?("\0")
        raise ArgumentError, 'gate paths must be absolute and NUL-free'
      end

      File.realpath(path).b
    end
    unless sources.is_a?(Array) && sources.length <= 128
      raise ArgumentError, 'invalid TypeScript source index'
    end

    main = File.join(root, 'main.ts')
    indexed = sources.map do |path|
      unless path.is_a?(String) && path.b.end_with?('.ts') && !path.b.include?("\0") &&
             path.b.split('/', -1).none? { |part| ['', '.', '..'].include?(part) }
        raise ArgumentError, 'invalid indexed TypeScript path'
      end
      source = File.join(root, path.b)
      unless File.file?(source) && File.realpath(source).b == source
        raise ArgumentError, 'indexed source must be a regular, unaliased file'
      end

      source
    end.sort
    raise ArgumentError, 'main.ts must be indexed' unless indexed.include?(main)

    raise ArgumentError, 'too many checks' unless checks.is_a?(Array) && checks.length <= 64
    explicit = checks.map do |check|
      args = check.fetch('args')
      expected = check.fetch('expectedOutput')
      NativeGate.validate_argv(args)
      unless expected.is_a?(String) && expected.bytesize <= NativeGate::OUTPUT_LIMIT
        raise ArgumentError, 'invalid expected output'
      end

      [:check, [main, *args.map(&:b)], expected.b]
    end
    node = resolve_node
    syntax = indexed.map { |source| [:syntax, [source], ''.b] }
    health = if split_health
               [:selfcheck, [main, '--fixture-trusted-health'], TRUSTED_HEALTH_OUTPUT]
             else
               [:selfcheck, [main, 'selfcheck'], SELFCHECK_OUTPUT]
             end
    NativeGate.sequence(syntax, health, explicit) do |kind, arguments, expected|
      stdin = ''.b
      if kind == :syntax
        source = arguments.fetch(0)
        stdin = File.binread(source, SOURCE_LIMIT + 1)
        if stdin.bytesize > SOURCE_LIMIT
          next NativeGate::Result.new(kind, [], ''.b, "TypeScript source exceeds byte limit: #{source}".b,
                                      nil, :input_limit, false)
        end
      end
      NativeGate.with_scratch do |scratch, _directory|
        params = { 'NODE' => node, 'SNAPSHOT' => root, 'SCRATCH' => scratch, 'STORE' => store, 'STATE' => state }
        argv = command(kind, params, arguments)
        execute(kind, argv, kind == :selfcheck ? scratch : root, scratch, stdin, expected)
      end
    end
  end

  def self.execute(kind, argv, directory, scratch, stdin, expected)
    env = { 'HOME' => scratch, 'TMPDIR' => scratch, 'XDG_CONFIG_HOME' => scratch,
            'PATH' => File.dirname(NativeGate::GIT) + ':/usr/bin:/bin', 'LC_ALL' => 'C',
            'OPENSSL_CONF' => '/dev/null', 'GIT_CONFIG_NOSYSTEM' => '1',
            'GIT_CONFIG_GLOBAL' => '/dev/null', 'GIT_CONFIG_SYSTEM' => '/dev/null' }
    captured = NativeCommand.run(argv, chdir: directory, env: env, stdin: stdin,
                                 timeout: NativeGate::TIMEOUT, output_limit: NativeGate::OUTPUT_LIMIT,
                                 rlimit_fsize: NativeGate::SCRATCH_SIZE, evidence: true, own_group: true)
    passed = captured.termination == :exit && captured.status.success? &&
             NativeGate.matches?(captured.stdout, expected)
    NativeGate::Result.new(kind, argv, captured.stdout, captured.stderr,
                           captured.status, captured.termination, passed)
  end
end
