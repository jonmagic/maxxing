require_relative 'native_git'

FIXTURE = "Ruby Git fixture\r\n\x00\xff".b.freeze

def unique_name(prefix)
  prefix + Random.urandom(16).unpack1('H*')
end

def remove_tree(path)
  if File.lstat(path).directory?
    Dir.children(path, encoding: Encoding::BINARY).each do |name|
      remove_tree(File.join(path, name))
    end
    Dir.rmdir(path)
  else
    File.unlink(path)
  end
end

def expect_git_rejection(prefix)
  yield
  raise "Expected Git rejection: #{prefix}"
rescue NativeGit::Error => error
  raise unless error.message.start_with?(prefix)
end

def selfcheck_command(directory)
  require_relative 'native_command'
  ruby = ['/usr/bin/ruby', '--disable=gems', '-e']
  success = NativeCommand.run(ruby + ['exit 0'], chdir: directory, env: {})
  raise 'Native command did not return a successful wait status' unless success.status&.success?

  script = '$stdout.sync = $stderr.sync = true; STDOUT.write("out"); STDERR.write("err"); sleep 30'
  result = NativeCommand.run(ruby + [script], chdir: directory, env: {}, timeout: 2,
                             output_limit: 16, evidence: true)
  unless result.stdout == 'out'.b && result.stderr == 'err'.b &&
         result.termination == :timeout && result.status&.signaled? &&
         result.status.termsig == Signal.list.fetch('KILL')
    raise 'Native command did not retain bounded timeout evidence'
  end
end

def selfcheck_acl
  handle = Fiddle::Handle::DEFAULT
  from_text = Fiddle::Function.new(handle['acl_from_text'], [Fiddle::TYPE_VOIDP], Fiddle::TYPE_VOIDP)
  free = Fiddle::Function.new(handle['acl_free'], [Fiddle::TYPE_VOIDP], Fiddle::TYPE_INT)
  validator = NativeGit.allocate
  freed = []
  validator.instance_variable_set(:@acl_free, lambda do |acl|
    result = free.call(acl)
    freed << acl.to_i if result.zero?
    result
  end)

  everyone = 'group:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::'
  deny = "#{everyone}deny:delete\n"
  allow = "#{everyone}allow:read\n"
  { deny: deny, allow: allow, mixed: deny + allow }.each do |kind, entries|
    freed.clear
    acl = from_text.call("!#acl 1\n#{entries}")
    raise "Cannot create ACL fixture: #{kind}" if acl.null?

    address = acl.to_i
    begin
      if kind == :deny
        validator.send(:reject_acl, kind, acl, 0)
      else
        expect_git_rejection('unsupported ACL on Git path:') do
          validator.send(:reject_acl, kind, acl, 0)
        end
      end
    ensure
      raise "ACL fixture was not freed exactly once: #{kind}" unless freed == [address]
    end
  end
end

def selfcheck
  selfcheck_acl
  directory = File.join(File.realpath(ENV.fetch('TMPDIR', '/tmp')).b, unique_name('maxxing-ruby-'))
  Dir.mkdir(directory, 0700)
  begin
    selfcheck_command(directory)
    NativeGit.run(directory, 'init', '--bare', '--quiet', '--template=',
                  '--initial-branch=main', '--object-format=sha1', '.')
    git = lambda do |*args, stdin: ''.b|
      NativeGit.run(directory, '--git-dir=.', *args, stdin: stdin).stdout.chomp
    end
    blob = git.call('hash-object', '-w', '--stdin', stdin: FIXTURE)
    make_tree = lambda do |path|
      *parents, filename = path.split('/')
      tree = git.call('mktree', '-z', stdin: "100755 blob #{blob}\t#{filename}\0".b)
      parents.reverse_each do |name|
        tree = git.call('mktree', '-z', stdin: "040000 tree #{tree}\t#{name}\0".b)
      end
      tree
    end
    commit = lambda do |tree, *parents, message:|
      git.call('-c', 'user.name=Maxxing Fixture', '-c', 'user.email=fixture@example.invalid',
               'commit-tree', tree, *parents, '-m', message)
    end
    source_path = 'implementations/ruby/src/Maxxing/Fixture.rb'
    tree = make_tree.call(source_path)
    base = commit.call(tree, message: 'Add fixture')
    next_commit = commit.call(tree, '-p', base, message: 'Advance fixture')
    stale_commit = commit.call(tree, '-p', base, message: 'Stale fixture update')
    git.call('update-ref', '--no-deref', NativeGit::MAIN, base, '0' * 40)

    legacy_paths = %w[remotes branches].map { |name| File.join(directory, name) }
    legacy_paths.each { |legacy| Dir.mkdir(legacy, 0700) }
    raise 'Empty legacy directories changed the pinned commit' unless NativeGit.new(directory).commit == base
    legacy_paths.each do |legacy|
      named_remote = File.join(legacy, 'legacy')
      File.binwrite(named_remote, "URL: /nonexistent\n")
      expect_git_rejection('unsupported Git storage path:') { NativeGit.new(directory) }
      File.unlink(named_remote)
      Dir.rmdir(legacy)
      File.binwrite(legacy, '')
      expect_git_rejection('unsupported Git storage path:') { NativeGit.new(directory) }
      File.unlink(legacy)
      Dir.mkdir(legacy, 0700)
    end

    non_ascii = File.join(directory, "objects/info/fixture-\xc5\xbf".b)
    File.binwrite(non_ascii, '')
    expect_git_rejection('non-ASCII Git storage name:') { NativeGit.new(directory) }
    File.unlink(non_ascii)

    %w[Implementations/Ruby/src/Maxxing/Fixture.rb implementations/ruby/src/maxxing/Fixture.rb].each do |path|
      alias_commit = commit.call(make_tree.call(path), message: 'Alias fixture')
      git.call('update-ref', '--no-deref', NativeGit::MAIN, alias_commit, base)
      expect_git_rejection('aliased Ruby root path:') { NativeGit.new(directory) }
      git.call('update-ref', '--no-deref', NativeGit::MAIN, base, alias_commit)
    end

    snapshot = NativeGit.new(directory)
    actual = snapshot.read_blob(source_path)
    unless snapshot.commit == base && actual.oid == blob && actual.bytes == FIXTURE && actual.executable?
      raise 'Committed fixture does not match the pinned snapshot'
    end

    config = File.join(directory, 'config')
    original_config = File.binread(config)
    File.binwrite(config, original_config + "\n[remote \"fixture\"]\n\turl = /nonexistent\n")
    expect_git_rejection('unsupported local Git configuration:') { snapshot.read_blob(source_path) }
    File.binwrite(config, original_config)

    competing_snapshot = NativeGit.new(directory)
    snapshot.compare_and_swap(base, next_commit)
    expect_git_rejection('main changed since the snapshot was pinned') do
      competing_snapshot.compare_and_swap(base, stale_commit)
    end
    raise 'Fixture main did not advance as expected' unless NativeGit.new(directory).commit == next_commit

    trailers = { 'Goal-Id' => 'fixture', 'Contract-Hash' => 'a' * 64, 'Ambition-Id' => 'fixture-ambition' }
    tail = "Contract-Hash: #{trailers.fetch('Contract-Hash')}\nAmbition-Id: #{trailers.fetch('Ambition-Id')}"
    tip = next_commit
    exact = nil
    { exact: 'Goal-Id: fixture', folded: "Goal-Id: fixture\n continuation",
      duplicate: "Goal-Id: fixture\nGoal-Id: fixture",
      empty_first_duplicate: "Goal-Id:\nGoal-Id: fixture" }.each do |kind, goal_lines|
      sibling = commit.call(tree, '-p', base, message: "Provenance fixture\n\n#{goal_lines}\n#{tail}")
      NativeGit.new(directory).compare_and_swap(tip, sibling)
      pinned = NativeGit.new(directory)
      unless pinned.commit == sibling && pinned.completed?(trailers) == (kind == :exact)
        raise "Incorrect Git provenance match: #{kind}"
      end
      exact = sibling if kind == :exact
      tip = sibling
    end

    replay_calls = []
    recorder = Module.new do
      define_method(:git) do |*args, **options|
        replay_calls << args if %w[show log].include?(args.first)
        super(*args, **options)
      end
      private :git
    end
    NativeGit.new(directory).compare_and_swap(tip, exact)
    pinned = NativeGit.new(directory)
    pinned.singleton_class.prepend(recorder)
    unless pinned.completed?(trailers) && replay_calls.map(&:first) == ['show']
      raise 'Exact tip replay did not stop before history scan'
    end
    deep = exact
    33.times { |i| deep = commit.call(tree, '-p', deep, message: "Paging fixture #{i}") }
    NativeGit.new(directory).compare_and_swap(exact, deep)
    pinned = NativeGit.new(directory)
    pinned.singleton_class.prepend(recorder)
    replay_calls.clear
    unless pinned.completed?(trailers) && replay_calls.map(&:first) == %w[show log log] &&
           replay_calls.drop(1).zip([1, 33]).all? { |args, skip| args.include?('--max-count=32') && args.include?("--skip=#{skip}") && args.include?(deep) }
      raise 'Older replay did not stop on the matching history page'
    end
  ensure
    remove_tree(directory)
  end
  puts 'PASS RubyGitFixture'
end

def selfcheck_queue
  require_relative 'queue_fixture'
  directory = File.join(File.realpath(ENV.fetch('TMPDIR', '/tmp')), unique_name('maxxing-ruby-queue-'))
  Dir.mkdir(directory, 0700)
  begin
    RubyQueueFixture.new(directory).verify
  ensure
    remove_tree(directory)
  end
end

case ARGV
when ['--fixture-native-queue']
  require_relative 'native_queue'
  NativeQueue.fixture
when ['--fixture-native-gate']
  require_relative 'native_gate'
  NativeGate.fixture
when ['--fixture-native-contracts']
  require_relative 'native_contracts'
  NativeContracts.fixture
when ['selfcheck'], ['--fixture-trusted-health']
  begin
    selfcheck
    if ARGV == ['selfcheck']
      selfcheck_queue
      puts 'selfcheck passed'
    end
  rescue StandardError => error
    warn "selfcheck failed: #{error.message}"
    exit 1
  end
when ['--fixture-native-state']
  require_relative 'native_state'
  NativeState.fixture
when ['--fixture-native-inference']
  require_relative 'native_inference'
  NativeInference.fixture
when ['--help']
  require_relative 'cli_actions'
  puts CliActions::USAGE
when ['--version']
  require_relative 'cli_actions'
  puts CliActions::VERSION
else
  if ARGV.first == 'run-queue' && ARGV.length == 4
    begin
      require_relative 'native_queue'
      NativeQueue.run(*ARGV.drop(1))
    rescue StandardError => error
      warn "run-queue failed: #{error.message}"
      exit 1
    end
  elsif ARGV.first == 'status' && ARGV.length == 2
    require_relative 'cli_actions'
    exit CliActions.status(ARGV.fetch(1))
  else
    require_relative 'cli_actions'
    reserved = %w[selfcheck --help --version run-queue status --fixture-trusted-health --fixture-native-queue --fixture-native-gate --fixture-native-contracts --fixture-native-state --fixture-native-inference]
    if ARGV.length == 1 && !reserved.include?(ARGV.first) && CliActions::HELP_ALIASES.include?(ARGV.first)
      puts CliActions::USAGE
    else
      warn CliActions::USAGE
      exit 2
    end
  end
end
