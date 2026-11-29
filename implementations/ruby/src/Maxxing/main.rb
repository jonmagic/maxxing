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

def capture(directory)
  path = File.join(directory, unique_name('capture-'))
  File.open(path, File::RDWR | File::CREAT | File::EXCL, 0600) do |file|
    File.unlink(path)
    file.binmode
    yield file
  end
end

def git(directory, *args)
  capture(directory) do |stdout|
    capture(directory) do |stderr|
      pid = Process.spawn(GIT_ENV, GIT, '--no-pager',
                          '-c', 'core.hooksPath=/dev/null',
                          '-c', 'core.attributesFile=/dev/null',
                          '-c', 'commit.gpgSign=false', *args,
                          chdir: directory, unsetenv_others: true,
                          in: File::NULL, out: stdout, err: stderr)
      begin
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
        loop do
          result = Process.waitpid2(pid, Process::WNOHANG)
          if result
            pid = nil
            unless result.last.success?
              stderr.rewind
              raise "git #{args.first} failed (#{result.last}): #{stderr.read.inspect}"
            end
            break
          end
          if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
            raise "git #{args.first} timed out"
          end
          sleep 0.01
        end
        stdout.rewind
        stdout.read
      ensure
        if pid
          begin
            Process.kill('KILL', pid)
          rescue Errno::ESRCH
            # The child exited before it could be killed.
          ensure
            Process.waitpid(pid)
          end
        end
      end
    end
  end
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

usage = 'Usage: ruby main.rb {selfcheck|--help|--version}'
case ARGV
when ['selfcheck']
  begin
    selfcheck
  rescue StandardError => error
    warn "selfcheck failed: #{error.message}"
    exit 1
  end
when ['--help']
  puts usage
when ['--version']
  puts 'maxxing-ruby 0.1.0'
else
  warn usage
  exit 2
end
