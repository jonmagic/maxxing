module NativeCommand
  Result = Struct.new(:stdout, :stderr, :status)
  class TimeoutError < StandardError; end
  class OutputLimitError < StandardError; end

  def self.run(argv, chdir:, env:, stdin: ''.b, timeout: 10, output_limit: 1024 * 1024)
    unless timeout.is_a?(Numeric) && timeout.real? && timeout.finite? && timeout > 0
      raise ArgumentError, 'timeout must be positive and finite'
    end
    unless output_limit.is_a?(Integer) && output_limit >= 0
      raise ArgumentError, 'output_limit must be a nonnegative integer'
    end
    raise ArgumentError, 'argv must not be empty' if argv.empty?

    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout.to_f
    raise ArgumentError, 'deadline must be finite' unless deadline.finite?

    endpoints = []
    begin
      input, writer = IO.pipe
      endpoints.concat([input, writer])
      stdout, child_stdout = IO.pipe
      endpoints.concat([stdout, child_stdout])
      stderr, child_stderr = IO.pipe
      endpoints.concat([stderr, child_stderr])
      endpoints.each(&:binmode)
      pid = Process.spawn(env, [argv.first, argv.first], *argv.drop(1),
                          chdir: chdir, unsetenv_others: true, pgroup: true,
                          in: input, out: child_stdout, err: child_stderr)
      [input, child_stdout, child_stderr].each(&:close)

      captures = { stdout => ''.b, stderr => ''.b }
      readers = captures.keys
      offset = 0
      remaining_output = output_limit
      writer.close if stdin.empty?
      loop do
        remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
        raise TimeoutError, 'command timed out' if remaining <= 0

        if readers.empty? && writer.closed?
          waited = Process.waitpid2(pid, Process::WNOHANG)
          if waited
            pid = nil
            return Result.new(captures.fetch(stdout), captures.fetch(stderr), waited.last)
          end
          sleep [remaining, 0.01].min
          next
        end

        ready = IO.select(readers, writer.closed? ? [] : [writer], nil, remaining)
        next unless ready

        ready[0].each do |stream|
          chunk = stream.read_nonblock([16_384, remaining_output + 1].min, exception: false)
          case chunk
          when nil
            readers.delete(stream)
            stream.close
          when :wait_readable
            next
          else
            remaining_output -= chunk.bytesize
            raise OutputLimitError, 'command output limit exceeded' if remaining_output < 0

            captures.fetch(stream) << chunk
          end
        end

        unless ready[1].empty?
          begin
            written = writer.write_nonblock(stdin.byteslice(offset, 16_384), exception: false)
            if written != :wait_writable
              offset += written
              writer.close if offset == stdin.bytesize
            end
          rescue Errno::EPIPE
            writer.close
          end
        end
      end
    ensure
      begin
        if pid
          begin
            Process.kill('KILL', -pid)
          rescue Errno::ESRCH
            # The process group has already exited.
          ensure
            Process.waitpid(pid)
          end
        end
      ensure
        endpoints.each { |io| io.close unless io.closed? }
      end
    end
  end
end
