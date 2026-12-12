require 'digest'
require 'json'
require 'shellwords'
require 'tmpdir'
require_relative './.lib/ensure_deps'
require_relative './.lib/formula_sandbox_access'

class TheiaIde < Formula
	extend EnsureDeps

	desc 'Cloud and desktop IDE based on the Eclipse Theia platform'
	homepage 'https://theia-ide.org/'
	url 'https://github.com/eclipse-theia/theia-ide.git',
		tag: "v1.77.0",
		revision: "93b8b1375b27e2455816993a8b3c3c0718bc960f"
	license 'MIT'

	livecheck do
		url :stable
		regex(/^v?(\d+(?:\.\d+){2})$/i)
		strategy :git
	end

	depends_on :linux
	depends_on 'epic/stuff/xdg-data-loader'
	depends_on 'shared-mime-info'
	ensure_build_dep 'node@24', command: 'node', minimum_version: '24'
	ensure_build_dep 'yarn', command: 'yarn', minimum_version: '1.7', version_below: '2'
	ensure_build_dep 'python@3.14', command: 'python3'
	ensure_build_dep 'make', command: 'make'
	ensure_build_dep 'pkgconf', command: 'pkg-config'

	allow_network_access! :build
	env :std

	def install
		ENV.prepend_path 'PKG_CONFIG_PATH', '/usr/share/pkgconfig'
		ENV['PUPPETEER_SKIP_DOWNLOAD'] = 'true'
		cache_root = HOMEBREW_CACHE/'npm_cache/theia-ide'
		ENV['XDG_CACHE_HOME'] = cache_root.to_s
		prepare_ffmpeg_cache(cache_root)
		prepare_ccache(cache_root)
		system_electron = prepare_build_manifests
		build_jobs = [ENV.make_jobs.to_i, 1].max
		child_jobs = [Math.sqrt(build_jobs).floor, 1].max
		ENV['CHILD_CONCURRENCY'] = child_jobs.to_s
		ENV['JOBS'] = [(build_jobs.to_f/child_jobs).ceil, 1].max.to_s
		extensions = prepare_native_extensions
		integrate_vscode_cli_usage if extensions.any? { |extension| extension[:name] == 'theia-flags' }

		# A system Electron rewrites the pinned electron version, which the lockfile does not contain.
		if extensions.empty? && !system_electron
			system 'yarn', 'install', '--frozen-lockfile'
		else
			system 'yarn', 'install'
		end
		copy_system_electron(system_electron) if system_electron

		system 'yarn', 'build:extensions'
		extensions.each do |extension|
			next unless extension[:has_build_script]

			system 'yarn', 'workspace', extension[:name], 'build'
		end

		system 'yarn', 'electron', 'build:prod'
		install_bundled_plugins(cache_root)
		install_local_vscode_extensions
		prepare_desktop_entry
		system 'yarn', 'electron', 'package:preview'

		app_dir = buildpath.glob('applications/electron/dist/linux*-unpacked').find(&:directory?)
		odie 'Could not find the packaged Theia IDE application' unless app_dir

		launcher = app_dir/'theia-ide-electron-app'
		odie 'Could not find the packaged Theia IDE launcher' unless launcher.executable?

		libexec.install app_dir.children
		install_cli_launcher
		install_desktop_entry
		install_workspace_mime_types
		install_keep_warm_service if extensions.any? { |extension| extension[:name] == 'theia-flags' }
	end

	def post_install
		system Formula['shared-mime-info'].opt_bin/'update-mime-database', HOMEBREW_PREFIX/'share/mime'
	end

	test do
		assert_match version.to_s, shell_output("#{bin}/theia --version")
		assert_predicate libexec/'theia-ide-electron-app.bin', :executable?
		desktop = (share/'applications/theia-ide-electron-app.desktop').read
		mime_types = desktop[/^MimeType=(.*)$/, 1].to_s.split(';')
		%w[inode/directory text/plain application/x-theia-workspace application/x-code-workspace].each do |mime_type|
			assert_includes mime_types, mime_type
		end

		mime_dir = testpath/'mime'
		(mime_dir/'packages').mkpath
		cp share/'mime/packages/theia-workspace.xml', mime_dir/'packages'
		system Formula['shared-mime-info'].opt_bin/'update-mime-database', mime_dir
		globs = (mime_dir/'globs2').read
		assert_match 'application/x-theia-workspace:*.theia-workspace', globs
		assert_match 'application/x-code-workspace:*.code-workspace', globs

		service = share/'systemd/user/theia-keep-warm.service'
		if service.file?
			assert_match '--keep-warm', service.read
			assert_match 'WantedBy=graphical-session.target', service.read
			assert_match 'KillSignal=SIGINT', service.read
		end
	end

	private

	def install_cli_launcher
		launcher = libexec/'theia-ide-electron-app'
		electron_node = libexec/'theia-ide-electron-app.bin'
		backend_main = libexec/'resources/app.asar/lib/backend/main.js'
		bundled_plugins = libexec/'resources/app/plugins'

		script = <<~SH
			#!/bin/sh
			backend_cli=0
			user_data_dir=
			previous=
			for arg do
				if [ "$previous" = --user-data-dir ]; then
					user_data_dir=$arg
				fi
				previous=$arg
				case "$arg" in
					--install-extension|--install-extension=*|--install-plugin|--install-plugin=*|--uninstall-extension|--uninstall-extension=*|--list-extensions|--show-versions)
						backend_cli=1
						;;
					--user-data-dir=*)
						user_data_dir=${arg#--user-data-dir=}
						;;
					--)
						break
						;;
				esac
			done

			if [ "$backend_cli" -eq 1 ]; then
				export THEIA_BACKEND_CLI=1
				export ELECTRON_RUN_AS_NODE=1
				# The backend resolves its config directory before CLI contributions see --user-data-dir.
				if [ -n "$user_data_dir" ]; then
					case "$user_data_dir" in
						/*) ;;
						*) user_data_dir="$PWD/$user_data_dir" ;;
					esac
					export THEIA_CONFIG_DIR="$user_data_dir"
				fi
				if [ -z "${THEIA_DEFAULT_PLUGINS:-}" ]; then
					export THEIA_DEFAULT_PLUGINS="local-dir:#{bundled_plugins}"
				fi
				exec "#{electron_node}" "#{backend_main}" "$@"
			fi

			exec "#{launcher}" "$@"
		SH

		(bin/'theia').write(script)
		chmod 0755, bin/'theia'
	end

	def prepare_desktop_entry
		hook = buildpath/'applications/electron/scripts/after-pack.js'
		File.open(hook, 'a') do |file|
			file.write <<~'JS'

				// Generate Homebrew's desktop entry during the existing directory build.
				const upstreamAfterPack = exports.default;
				exports.default = async function (context) {
					await upstreamAfterPack(context);
					if (context.electronPlatformName !== 'linux') {
						return;
					}

					try {
						const builderRequire = require('module').createRequire(require.resolve('electron-builder'));
						const { LinuxTargetHelper } = builderRequire('app-builder-lib/out/targets/LinuxTargetHelper');
						const helper = new LinuxTargetHelper(context.packager);
						const destination = path.join(context.outDir, 'homebrew-desktop-entry', helper.getDesktopFileName() + '.desktop');
						await helper.writeDesktopEntry(context.packager.platformSpecificBuildOptions, undefined, destination);
					} catch (error) {
						console.warn('Could not generate the Homebrew desktop entry:', error);
					}
				};
			JS
		end
	end

	def install_desktop_entry
		desktop_dir = buildpath/'applications/electron/dist/homebrew-desktop-entry'

		begin
			desktop_files = desktop_dir.glob('*.desktop')
			raise 'Electron Builder generated an unexpected number of desktop entries' unless desktop_files.length == 1

			desktop_file = desktop_files.first
			contents = desktop_file.read
			exec_lines = contents.lines.count { |line| line.start_with?('Exec=') }
			raise 'Generated desktop entry does not contain exactly one Exec entry' unless exec_lines == 1

			exec_path = (opt_bin/'theia').to_s
			exec_path = %("#{exec_path.gsub('\\', '\\\\').gsub('"', '\\"')}") unless exec_path.match?(/\A[\/0-9A-Za-z._-]+\z/)
			contents = contents.sub(/^Exec=(?:"(?:[^"\\]|\\.)*"|\S+)(.*)$/, "Exec=#{exec_path}\\1")

			icon_lines = contents.lines.count { |line| line.start_with?('Icon=') }
			raise 'Generated desktop entry does not contain exactly one Icon entry' unless icon_lines == 1
			icon_name = contents[/^Icon=(.+)$/, 1]&.strip
			raise 'Generated desktop entry contains an invalid Icon entry' unless icon_name&.match?(/\A[A-Za-z0-9._-]+\z/)

			icon_source = buildpath/'applications/electron/resources/icons/LinuxLauncherIcons/512x512.png'
			raise 'Could not find the Theia launcher icon' unless icon_source.file?

			icon_file = "#{icon_name}.png"
			icon_path = opt_share/'icons'/icon_file
			contents = contents.sub(/^Icon=.*$/, "Icon=#{icon_path}")
			mime_types = contents[/^MimeType=(.*)$/, 1]
			additional_mime_types = %w[text/plain application/x-theia-workspace application/x-code-workspace]
			mime_entry = "MimeType=#{(mime_types.to_s.split(';') + additional_mime_types).reject(&:empty?).uniq.join(';')};"
			if mime_types
				contents = contents.sub(/^MimeType=.*$/, mime_entry)
			else
				contents = contents.sub(/^\[Desktop Entry\]$/, "[Desktop Entry]\n#{mime_entry}")
			end
			desktop_file.atomic_write(contents)

			(share/'icons').install icon_source => icon_file
			(share/'applications').install desktop_file
		rescue StandardError => e
			opoo "Could not generate Theia desktop entry with Electron Builder; continuing without desktop integration: #{e.message}"
		end
	end

	# The native theia-flags extension provides --keep-warm and handles SIGINT.
	def install_keep_warm_service
		exec_path = (opt_bin/'theia').to_s.gsub(/[\\"]/) { |char| "\\#{char}" }.gsub('%', '%%').gsub('		(share/'mime/packages/theia-workspace.xml').write <<~XML
			<?xml version="1.0" encoding="UTF-8"?>
			<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
				<mime-type type="application/x-theia-workspace">
					<comment>Theia Workspace</comment>
					<sub-class-of type="application/json"/>
					<glob pattern="*.theia-workspace"/>
				</mime-type>
				<mime-type type="application/x-code-workspace">
					<comment>VS Code Workspace</comment>
					<sub-class-of type="application/json"/>
					<glob pattern="*.code-workspace"/>
				</mime-type>
			</mime-info>
		XML
	end

	# Runs after the plugin cache is stored, so local VS Code extensions are never cached as downloaded plugins.
	def install_local_vscode_extensions
		extensions_path = ENV['HOMEBREW_THEIA_EXTENSIONS']
		return if extensions_path.to_s.empty?

		plugin_dir = buildpath/'plugins'
		plugin_dir.mkpath
		Pathname(extensions_path).expand_path.children.select { |path| vscode_extension?(path) }.each do |path|
			destination = plugin_dir/path.basename
			odie "VS Code extension clashes with a downloaded plugin: #{destination}" if destination.exist? || destination.symlink?

			cp_r path.realpath, destination
		end
	end

	def vscode_extension?(path)
		manifest_path = path/'package.json'
		manifest_path.file? && JSON.parse(manifest_path.read).dig('engines', 'vscode')
	end

	def prepare_ffmpeg_cache(cache_root)
		cache = cache_root/'theia-cli-cache'
		cache.mkpath
		tmp_root = Pathname(ENV.fetch('TMPDIR'))/'theia-cli'
		tmp_root.mkpath
		link = tmp_root/'cache'
		rm_rf link if link.exist? || link.symlink?
		ln_s cache, link
	end

	def prepare_ccache(cache_root)
		ccache = Utils::Shell.which('ccache') || Utils::Shell.which('ccache', ORIGINAL_PATHS)
		return unless ccache

		ENV['CCACHE_DIR'] ||= (cache_root/'ccache').to_s
		ENV['CCACHE_BASEDIR'] ||= buildpath.to_s
		{ 'CC' => 'cc', 'CXX' => 'c++' }.each do |var, default|
			compiler = ENV[var].to_s.strip
			compiler = default if compiler.empty?
			next if File.basename(compiler.split.first) == 'ccache'

			ENV[var] = "#{ccache.to_s.shellescape} #{compiler}"
		end
	end

	def install_bundled_plugins(cache_root)
		package_path = buildpath/'package.json'
		package_json = package_path.read
		package = JSON.parse(package_json)
		fingerprint = Digest::SHA256.hexdigest(JSON.generate({
			plugins: package['theiaPlugins'],
			excluded: package['theiaPluginsExcludeIds'],
		}))

		cache = cache_root/'plugins'/fingerprint
		source = cache.directory? ? cache : cache.parent.glob("*/#{fingerprint}").find(&:directory?)
		if source
			plugins = buildpath/'plugins'
			plugins.mkpath
			system 'cp', '-a', '--reflink=auto', "#{source}/.", plugins

			# A bundle unpacks into individual plugin dirs. Skip its URL while
			# letting Theia resolve plugin dependencies against its current API.
			package['theiaPlugins'] = {}
			begin
				package_path.atomic_write(JSON.generate(package))
				system 'yarn', 'download:plugins'
			ensure
				package_path.atomic_write(package_json)
			end
		else
			system 'yarn', 'download:plugins'
		end

		store_plugin_cache(cache) unless source == cache
	end

	def store_plugin_cache(cache)
		plugins = buildpath/'plugins'
		return unless plugins.directory?

		# Publish only complete copies and leave a concurrent winner intact.
		cache.parent.mkpath
		staging = Pathname(Dir.mktmpdir('.plugins-', cache.parent))
		system 'cp', '-a', '--reflink=auto', "#{plugins}/.", staging
		staging.rename(cache)
	rescue Errno::EEXIST, Errno::ENOTEMPTY
		raise unless cache.directory?
	ensure
		rm_rf staging if staging
	end

	def prepare_build_manifests
		root_package_path = buildpath/'package.json'
		root_package = JSON.parse(root_package_path.read)
		root_package['workspaces'] = ['applications/electron', 'theia-extensions/*']

		plugins = root_package.fetch('theiaPlugins')
		plugins.delete('vscjava.vscode-java-pack')
		plugins.delete('vscjava.vscode-java-dependency')

		excluded = root_package.fetch('theiaPluginsExcludeIds')
		excluded.concat([
			'redhat.java',
			'vscjava.vscode-gradle',
			'vscjava.vscode-java-debug',
			'vscjava.vscode-java-dependency',
			'vscjava.vscode-java-test',
			'vscjava.vscode-maven',
			'vscode.theme-abyss',
			'vscode.theme-kimbie-dark',
			'vscode.theme-monokai',
			'vscode.theme-monokai-dimmed',
			'vscode.theme-quietlight',
			'vscode.theme-red',
			'vscode.theme-solarized-dark',
			'vscode.theme-solarized-light',
			'vscode.theme-tomorrow-night-blue',
			'vscode.vscode-theme-seti',
		])
		root_package['theiaPluginsExcludeIds'] = excluded.uniq

		lint_dependencies = %w[
			@eclipse-dash/nodejs-wrapper
			@typescript-eslint/eslint-plugin
			@typescript-eslint/eslint-plugin-tslint
			@typescript-eslint/parser
			eslint
			eslint-plugin-deprecation
			eslint-plugin-import
			eslint-plugin-no-null
			eslint-plugin-no-unsanitized
			eslint-plugin-react
		]
		lint_dependencies.each { |dependency| root_package.fetch('devDependencies').delete(dependency) }
		root_package_path.atomic_write(JSON.pretty_generate(root_package) + "\n")

		electron_package_path = buildpath/'applications/electron/package.json'
		electron_package = JSON.parse(electron_package_path.read)
		test_dependencies = %w[
			@wdio/cli
			@wdio/local-runner
			@wdio/mocha-framework
			@wdio/spec-reporter
			chai
			electron-chromedriver
			electron-mocha
			mocha
			wdio-chromedriver-service
			webdriverio
		]
		test_dependencies.each { |dependency| electron_package.fetch('devDependencies').delete(dependency) }
		electron_package.fetch('dependencies').delete('@theia/test')
		disable_ai_extensions(electron_package) if ENV['HOMEBREW_THEIA_NO_AI'] == '1'

		system_electron = find_system_electron(electron_package.dig('devDependencies', 'electron'))
		if system_electron
			electron_package['devDependencies']['electron'] = system_electron[:version]
			patch_electron_builder(system_electron)
		end
		electron_package_path.atomic_write(JSON.pretty_generate(electron_package) + "\n")
		system_electron
	end

	def disable_ai_extensions(electron_package)
		electron_package.fetch('dependencies').delete_if { |name, _version| name.start_with?('@theia/ai-') }

		product_package_path = buildpath/'theia-extensions/product/package.json'
		product_package = JSON.parse(product_package_path.read)
		product_package.fetch('dependencies').delete_if { |name, _version| name.start_with?('@theia/ai-') }
		product_package_path.atomic_write(JSON.pretty_generate(product_package) + "\n")

		frontend_module_path = buildpath/'theia-extensions/product/src/browser/theia-ide-frontend-module.ts'
		frontend_module = frontend_module_path.read
		registry_import = "import { AIRegistryConfiguration } from '@theia/ai-registry/lib/common/ai-registry-configuration';\n"
		configuration_import = %r{^import \{ TheiaIDEAIRegistryConfiguration \} from '\./theia-ide-ai-registry-configuration(?:\.js)?';\n}
		odie 'Could not remove Theia IDE AI registry imports' unless frontend_module.sub!(registry_import, '') && frontend_module.sub!(configuration_import, '')

		ai_binding = [
			'    if (isBound(AIRegistryConfiguration)) {',
			'        rebind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();',
			'    } else {',
			'        bind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();',
			'    }',
		].join("\n") + "\n"
		odie 'Could not remove Theia IDE AI registry binding' unless frontend_module.include?(ai_binding)

		frontend_module.sub!(ai_binding, '')
		frontend_module_path.atomic_write(frontend_module)
		rm_f buildpath/'theia-extensions/product/src/browser/theia-ide-ai-registry-configuration.ts'
	end

	def find_system_electron(required_version)
		major = required_version.to_s[/\d+/]
		return unless major

		Pathname('/usr/lib').glob('electron*/version').filter_map do |version_file|
			version = version_file.read.strip
			dist = version_file.dirname
			next unless version.start_with?("#{major}.") && (dist/'electron').executable?

			{ version:, dist: }
		end.max_by { |electron| Version.new(electron[:version]) }
	end

	def patch_electron_builder(system_electron)
		config_path = buildpath/'applications/electron/electron-builder.yml'
		config = config_path.read
		config = config.sub(/^electronVersion:.*$/, "electronVersion: #{system_electron[:version]}")
		config_path.atomic_write(config)
	end

	def copy_system_electron(system_electron)
		dist = buildpath/'node_modules/electron/dist'
		rm_rf dist if dist.exist? || dist.symlink?
		mkdir_p dist
		system 'cp', '-a', '--reflink=auto', "#{system_electron[:dist]}/.", dist
	end

	def prepare_native_extensions
		extensions_path = ENV['HOMEBREW_THEIA_EXTENSIONS']
		return [] if extensions_path.to_s.empty?

		root = Pathname(extensions_path).expand_path
		odie "Native extension path does not exist: #{root}" unless root.directory?

		# Copy the folders as is, so extensions can reach shared helpers by relative path like in the repo.
		# VS Code extensions go to the built-in plugins instead, in install_local_vscode_extensions.
		entries = root.children.select { |entry| entry.directory? && !vscode_extension?(entry) }
		entries.each do |entry|
			target = buildpath/'theia-extensions'/entry.basename
			odie "Native extension tree entry clashes with Theia IDE's own: #{target}" if target.exist? || target.symlink?

			cp_r entry.realpath, target
		end
		extension_paths = entries.map { |entry| buildpath/'theia-extensions'/entry.basename }.select { |path| (path/'package.json').file? }
		odie "No native Theia extensions found in #{root}" if extension_paths.empty?

		electron_package_path = buildpath/'applications/electron/package.json'
		electron_package = JSON.parse(electron_package_path.read)
		dependencies = electron_package.fetch('dependencies')

		extensions = extension_paths.sort.map do |path|
			manifest = JSON.parse((path/'package.json').read)
			name = manifest['name']
			dependencies[name] = manifest['version']

			{
				name:,
				has_build_script: manifest.dig('scripts', 'build').to_s.length.positive?,
			}
		end

		electron_package_path.atomic_write(JSON.pretty_generate(electron_package) + "\n")
		integrate_webview_context_fix if extensions.any? { |extension| extension[:name] == 'theia-webview-context-fix' }
		extensions
	end

	def integrate_vscode_cli_usage
		usage_path = buildpath/'applications/electron/scripts/cli-usage.js'
		source = usage_path.read

		# theia-flags prints the combined help from the Electron main process, so drop Theia's early --help exit.
		help_block = /^    if \(hasFlag\(\['--help'\]\)\) \{\n.*?^        process\.exit\(0\);\n    \}\n/m
		odie "Homebrew integration for theia-flags is out of date for Theia #{version}. Update the Theia formula. The expected CLI help layout was not found." unless source.match?(help_block)
		usage_path.atomic_write(source.sub(help_block, ''))
	end

	def integrate_webview_context_fix
		esbuild_path = buildpath/'applications/electron/esbuild.mjs'
		source = esbuild_path.read
		import_line = "import { webviewContextFixPlugin } from 'theia-webview-context-fix/esbuild';"
		plugin_line = 'browserOptions.plugins.push(webviewContextFixPlugin());'

		return if source.include?(import_line) && source.include?(plugin_line)
		odie "Homebrew integration for theia-webview-context-fix is incomplete for Theia #{version}. Update the Theia formula." if source.include?(import_line) || source.include?(plugin_line)

		import_anchor = "import esbuild from 'esbuild';"
		plugin_anchor = 'const browserContext = await esbuild.context(browserOptions);'
		odie "Homebrew integration for theia-webview-context-fix is out of date for Theia #{version}. Update the Theia formula. The expected esbuild layout was not found." unless source.include?(import_anchor) && source.include?(plugin_anchor)

		source = source.sub(import_anchor, "#{import_anchor}\n#{import_line}")
		source = source.sub(plugin_anchor, "#{plugin_line}\n#{plugin_anchor}")
		esbuild_path.atomic_write(source)
	end
end
, '$')
		(share/'systemd/user/theia-keep-warm.service').write <<~UNIT
			[Unit]
			Description=Theia IDE resident process
			PartOf=graphical-session.target
			After=graphical-session-pre.target

			[Service]
			Type=exec
			ExecStart="#{exec_path}" --keep-warm
			KillSignal=SIGINT
			KillMode=mixed
			Restart=on-failure
			RestartSec=3s

			[Install]
			WantedBy=graphical-session.target
		UNIT
	end

	def install_workspace_mime_types
		(share/'mime/packages/theia-workspace.xml').write <<~XML
			<?xml version="1.0" encoding="UTF-8"?>
			<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
				<mime-type type="application/x-theia-workspace">
					<comment>Theia Workspace</comment>
					<sub-class-of type="application/json"/>
					<glob pattern="*.theia-workspace"/>
				</mime-type>
				<mime-type type="application/x-code-workspace">
					<comment>VS Code Workspace</comment>
					<sub-class-of type="application/json"/>
					<glob pattern="*.code-workspace"/>
				</mime-type>
			</mime-info>
		XML
	end

	# Runs after the plugin cache is stored, so local VS Code extensions are never cached as downloaded plugins.
	def install_local_vscode_extensions
		extensions_path = ENV['HOMEBREW_THEIA_EXTENSIONS']
		return if extensions_path.to_s.empty?

		plugin_dir = buildpath/'plugins'
		plugin_dir.mkpath
		Pathname(extensions_path).expand_path.children.select { |path| vscode_extension?(path) }.each do |path|
			destination = plugin_dir/path.basename
			odie "VS Code extension clashes with a downloaded plugin: #{destination}" if destination.exist? || destination.symlink?

			cp_r path.realpath, destination
		end
	end

	def vscode_extension?(path)
		manifest_path = path/'package.json'
		manifest_path.file? && JSON.parse(manifest_path.read).dig('engines', 'vscode')
	end

	def prepare_ffmpeg_cache(cache_root)
		cache = cache_root/'theia-cli-cache'
		cache.mkpath
		tmp_root = Pathname(ENV.fetch('TMPDIR'))/'theia-cli'
		tmp_root.mkpath
		link = tmp_root/'cache'
		rm_rf link if link.exist? || link.symlink?
		ln_s cache, link
	end

	def prepare_ccache(cache_root)
		ccache = Utils::Shell.which('ccache') || Utils::Shell.which('ccache', ORIGINAL_PATHS)
		return unless ccache

		ENV['CCACHE_DIR'] ||= (cache_root/'ccache').to_s
		ENV['CCACHE_BASEDIR'] ||= buildpath.to_s
		{ 'CC' => 'cc', 'CXX' => 'c++' }.each do |var, default|
			compiler = ENV[var].to_s.strip
			compiler = default if compiler.empty?
			next if File.basename(compiler.split.first) == 'ccache'

			ENV[var] = "#{ccache.to_s.shellescape} #{compiler}"
		end
	end

	def install_bundled_plugins(cache_root)
		package_path = buildpath/'package.json'
		package_json = package_path.read
		package = JSON.parse(package_json)
		fingerprint = Digest::SHA256.hexdigest(JSON.generate({
			plugins: package['theiaPlugins'],
			excluded: package['theiaPluginsExcludeIds'],
		}))

		cache = cache_root/'plugins'/fingerprint
		source = cache.directory? ? cache : cache.parent.glob("*/#{fingerprint}").find(&:directory?)
		if source
			plugins = buildpath/'plugins'
			plugins.mkpath
			system 'cp', '-a', '--reflink=auto', "#{source}/.", plugins

			# A bundle unpacks into individual plugin dirs. Skip its URL while
			# letting Theia resolve plugin dependencies against its current API.
			package['theiaPlugins'] = {}
			begin
				package_path.atomic_write(JSON.generate(package))
				system 'yarn', 'download:plugins'
			ensure
				package_path.atomic_write(package_json)
			end
		else
			system 'yarn', 'download:plugins'
		end

		store_plugin_cache(cache) unless source == cache
	end

	def store_plugin_cache(cache)
		plugins = buildpath/'plugins'
		return unless plugins.directory?

		# Publish only complete copies and leave a concurrent winner intact.
		cache.parent.mkpath
		staging = Pathname(Dir.mktmpdir('.plugins-', cache.parent))
		system 'cp', '-a', '--reflink=auto', "#{plugins}/.", staging
		staging.rename(cache)
	rescue Errno::EEXIST, Errno::ENOTEMPTY
		raise unless cache.directory?
	ensure
		rm_rf staging if staging
	end

	def prepare_build_manifests
		root_package_path = buildpath/'package.json'
		root_package = JSON.parse(root_package_path.read)
		root_package['workspaces'] = ['applications/electron', 'theia-extensions/*']

		plugins = root_package.fetch('theiaPlugins')
		plugins.delete('vscjava.vscode-java-pack')
		plugins.delete('vscjava.vscode-java-dependency')

		excluded = root_package.fetch('theiaPluginsExcludeIds')
		excluded.concat([
			'redhat.java',
			'vscjava.vscode-gradle',
			'vscjava.vscode-java-debug',
			'vscjava.vscode-java-dependency',
			'vscjava.vscode-java-test',
			'vscjava.vscode-maven',
			'vscode.theme-abyss',
			'vscode.theme-kimbie-dark',
			'vscode.theme-monokai',
			'vscode.theme-monokai-dimmed',
			'vscode.theme-quietlight',
			'vscode.theme-red',
			'vscode.theme-solarized-dark',
			'vscode.theme-solarized-light',
			'vscode.theme-tomorrow-night-blue',
			'vscode.vscode-theme-seti',
		])
		root_package['theiaPluginsExcludeIds'] = excluded.uniq

		lint_dependencies = %w[
			@eclipse-dash/nodejs-wrapper
			@typescript-eslint/eslint-plugin
			@typescript-eslint/eslint-plugin-tslint
			@typescript-eslint/parser
			eslint
			eslint-plugin-deprecation
			eslint-plugin-import
			eslint-plugin-no-null
			eslint-plugin-no-unsanitized
			eslint-plugin-react
		]
		lint_dependencies.each { |dependency| root_package.fetch('devDependencies').delete(dependency) }
		root_package_path.atomic_write(JSON.pretty_generate(root_package) + "\n")

		electron_package_path = buildpath/'applications/electron/package.json'
		electron_package = JSON.parse(electron_package_path.read)
		test_dependencies = %w[
			@wdio/cli
			@wdio/local-runner
			@wdio/mocha-framework
			@wdio/spec-reporter
			chai
			electron-chromedriver
			electron-mocha
			mocha
			wdio-chromedriver-service
			webdriverio
		]
		test_dependencies.each { |dependency| electron_package.fetch('devDependencies').delete(dependency) }
		electron_package.fetch('dependencies').delete('@theia/test')
		disable_ai_extensions(electron_package) if ENV['HOMEBREW_THEIA_NO_AI'] == '1'

		system_electron = find_system_electron(electron_package.dig('devDependencies', 'electron'))
		if system_electron
			electron_package['devDependencies']['electron'] = system_electron[:version]
			patch_electron_builder(system_electron)
		end
		electron_package_path.atomic_write(JSON.pretty_generate(electron_package) + "\n")
		system_electron
	end

	def disable_ai_extensions(electron_package)
		electron_package.fetch('dependencies').delete_if { |name, _version| name.start_with?('@theia/ai-') }

		product_package_path = buildpath/'theia-extensions/product/package.json'
		product_package = JSON.parse(product_package_path.read)
		product_package.fetch('dependencies').delete_if { |name, _version| name.start_with?('@theia/ai-') }
		product_package_path.atomic_write(JSON.pretty_generate(product_package) + "\n")

		frontend_module_path = buildpath/'theia-extensions/product/src/browser/theia-ide-frontend-module.ts'
		frontend_module = frontend_module_path.read
		registry_import = "import { AIRegistryConfiguration } from '@theia/ai-registry/lib/common/ai-registry-configuration';\n"
		configuration_import = %r{^import \{ TheiaIDEAIRegistryConfiguration \} from '\./theia-ide-ai-registry-configuration(?:\.js)?';\n}
		odie 'Could not remove Theia IDE AI registry imports' unless frontend_module.sub!(registry_import, '') && frontend_module.sub!(configuration_import, '')

		ai_binding = [
			'    if (isBound(AIRegistryConfiguration)) {',
			'        rebind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();',
			'    } else {',
			'        bind(AIRegistryConfiguration).to(TheiaIDEAIRegistryConfiguration).inSingletonScope();',
			'    }',
		].join("\n") + "\n"
		odie 'Could not remove Theia IDE AI registry binding' unless frontend_module.include?(ai_binding)

		frontend_module.sub!(ai_binding, '')
		frontend_module_path.atomic_write(frontend_module)
		rm_f buildpath/'theia-extensions/product/src/browser/theia-ide-ai-registry-configuration.ts'
	end

	def find_system_electron(required_version)
		major = required_version.to_s[/\d+/]
		return unless major

		Pathname('/usr/lib').glob('electron*/version').filter_map do |version_file|
			version = version_file.read.strip
			dist = version_file.dirname
			next unless version.start_with?("#{major}.") && (dist/'electron').executable?

			{ version:, dist: }
		end.max_by { |electron| Version.new(electron[:version]) }
	end

	def patch_electron_builder(system_electron)
		config_path = buildpath/'applications/electron/electron-builder.yml'
		config = config_path.read
		config = config.sub(/^electronVersion:.*$/, "electronVersion: #{system_electron[:version]}")
		config_path.atomic_write(config)
	end

	def copy_system_electron(system_electron)
		dist = buildpath/'node_modules/electron/dist'
		rm_rf dist if dist.exist? || dist.symlink?
		mkdir_p dist
		system 'cp', '-a', '--reflink=auto', "#{system_electron[:dist]}/.", dist
	end

	def prepare_native_extensions
		extensions_path = ENV['HOMEBREW_THEIA_EXTENSIONS']
		return [] if extensions_path.to_s.empty?

		root = Pathname(extensions_path).expand_path
		odie "Native extension path does not exist: #{root}" unless root.directory?

		# Copy the folders as is, so extensions can reach shared helpers by relative path like in the repo.
		# VS Code extensions go to the built-in plugins instead, in install_local_vscode_extensions.
		entries = root.children.select { |entry| entry.directory? && !vscode_extension?(entry) }
		entries.each do |entry|
			target = buildpath/'theia-extensions'/entry.basename
			odie "Native extension tree entry clashes with Theia IDE's own: #{target}" if target.exist? || target.symlink?

			cp_r entry.realpath, target
		end
		extension_paths = entries.map { |entry| buildpath/'theia-extensions'/entry.basename }.select { |path| (path/'package.json').file? }
		odie "No native Theia extensions found in #{root}" if extension_paths.empty?

		electron_package_path = buildpath/'applications/electron/package.json'
		electron_package = JSON.parse(electron_package_path.read)
		dependencies = electron_package.fetch('dependencies')

		extensions = extension_paths.sort.map do |path|
			manifest = JSON.parse((path/'package.json').read)
			name = manifest['name']
			dependencies[name] = manifest['version']

			{
				name:,
				has_build_script: manifest.dig('scripts', 'build').to_s.length.positive?,
			}
		end

		electron_package_path.atomic_write(JSON.pretty_generate(electron_package) + "\n")
		integrate_webview_context_fix if extensions.any? { |extension| extension[:name] == 'theia-webview-context-fix' }
		extensions
	end

	def integrate_vscode_cli_usage
		usage_path = buildpath/'applications/electron/scripts/cli-usage.js'
		source = usage_path.read

		# theia-flags prints the combined help from the Electron main process, so drop Theia's early --help exit.
		help_block = /^    if \(hasFlag\(\['--help'\]\)\) \{\n.*?^        process\.exit\(0\);\n    \}\n/m
		odie "Homebrew integration for theia-flags is out of date for Theia #{version}. Update the Theia formula. The expected CLI help layout was not found." unless source.match?(help_block)
		usage_path.atomic_write(source.sub(help_block, ''))
	end

	def integrate_webview_context_fix
		esbuild_path = buildpath/'applications/electron/esbuild.mjs'
		source = esbuild_path.read
		import_line = "import { webviewContextFixPlugin } from 'theia-webview-context-fix/esbuild';"
		plugin_line = 'browserOptions.plugins.push(webviewContextFixPlugin());'

		return if source.include?(import_line) && source.include?(plugin_line)
		odie "Homebrew integration for theia-webview-context-fix is incomplete for Theia #{version}. Update the Theia formula." if source.include?(import_line) || source.include?(plugin_line)

		import_anchor = "import esbuild from 'esbuild';"
		plugin_anchor = 'const browserContext = await esbuild.context(browserOptions);'
		odie "Homebrew integration for theia-webview-context-fix is out of date for Theia #{version}. Update the Theia formula. The expected esbuild layout was not found." unless source.include?(import_anchor) && source.include?(plugin_anchor)

		source = source.sub(import_anchor, "#{import_anchor}\n#{import_line}")
		source = source.sub(plugin_anchor, "#{plugin_line}\n#{plugin_anchor}")
		esbuild_path.atomic_write(source)
	end
end
