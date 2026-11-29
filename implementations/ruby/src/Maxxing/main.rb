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

def selfcheck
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
  ensure
    remove_tree(directory)
  end
  puts 'PASS RubyGitFixture', 'selfcheck passed'
end

usage = 'Usage: ruby main.rb {selfcheck|--fixture-native-contracts|--help|--version}'
case ARGV
when ['--fixture-native-gate']
  require_relative 'native_gate'
  NativeGate.fixture
when ['--fixture-native-contracts']
  require_relative 'native_contracts'
  NativeContracts.fixture
when ['selfcheck']
  begin
    selfcheck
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
  puts usage
when ['--version']
  puts 'maxxing-ruby 0.1.0'
else
  warn usage
  exit 2
end
