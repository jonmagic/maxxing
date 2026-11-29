require_relative 'native_command'

GIT = '/Library/Developer/CommandLineTools/usr/bin/git'.freeze
GIT_ENV = {
  'GIT_CONFIG_NOSYSTEM' => '1',
  'GIT_CONFIG_SYSTEM' => '/dev/null',
  'GIT_CONFIG_GLOBAL' => '/dev/null',
  'GIT_ATTR_NOSYSTEM' => '1',
  'LC_ALL' => 'C'
}.freeze
FIXTURE = "Ruby Git fixture\n".b.freeze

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

def git(directory, *args)
  result = NativeCommand.run(
    [GIT, '--no-pager', '-c', 'core.hooksPath=/dev/null',
     '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgSign=false',
     '-c', 'tag.gpgSign=false', *args],
    chdir: directory, env: GIT_ENV
  )
  unless result.status.success?
    raise "git #{args.first} failed (#{result.status}): #{result.stderr.inspect}"
  end

  result.stdout
rescue NativeCommand::TimeoutError
  raise "git #{args.first} timed out"
rescue NativeCommand::OutputLimitError => error
  raise "git #{args.first} failed: #{error.message}"
end

def selfcheck
  directory = File.join(ENV.fetch('TMPDIR', '/tmp').b, unique_name('maxxing-ruby-'))
  Dir.mkdir(directory, 0700)
  begin
    git(directory, 'init', '--quiet', '--template=', '--initial-branch=main')
    git(directory, 'config', '--local', 'user.name', 'Maxxing Fixture')
    git(directory, 'config', '--local', 'user.email', 'fixture@example.invalid')
    File.binwrite(File.join(directory, 'fixture.txt'), FIXTURE)
    git(directory, 'add', '--', 'fixture.txt')
    git(directory, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Add fixture')
    actual = git(directory, 'show', 'HEAD:fixture.txt')
    raise 'Committed fixture bytes differ from expected bytes' unless actual == FIXTURE
  ensure
    remove_tree(directory)
  end
  puts 'PASS RubyGitFixture', 'selfcheck passed'
end

usage = 'Usage: ruby main.rb {selfcheck|--fixture-native-contracts|--help|--version}'
case ARGV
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
